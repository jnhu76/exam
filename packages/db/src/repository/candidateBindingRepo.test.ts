import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { getWorkerScopedTestDb } from "../testDb.js";
import { schema } from "../schema/pg.js";
import { createCandidateRepo } from "./candidateRepo.js";
import type { Database } from "../types.js";

/**
 * ADR-030 D2 (#645) — real-PostgreSQL semantics for the candidate binding
 * CAS primitives: bind only from UNBOUND, unbind/rebind CAS on the KNOWN
 * previous account (a concurrent change loses instead of unbinding/rebinding
 * the wrong account), and the (org, user_id) unique index owning D2's
 * CANDIDATE_IDENTITY_CONFLICT rejection rule.
 */

function createContext(orgId: string): RequestContext {
  return {
    actorId: randomUUID(),
    organizationId: orgId,
    role: "Admin",
    permissions: [],
    sessionId: randomUUID(),
    targetOrganizationId: orgId,
  };
}

function pgCode(err: unknown): string | undefined {
  let current: unknown = err;
  while (current && typeof current === "object") {
    const code = (current as { code?: string }).code;
    if (code) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

let db: Database;
let ctx: RequestContext;
let orgId: string;
let cleanup: (() => Promise<void>) | undefined;

async function seedUser(
  name: string,
  organizationId: string = orgId,
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.users).values({
    id,
    organizationId,
    username: `s4b-bind-${id.slice(0, 8)}`,
    passwordHash: "x",
    name,
    role: "Candidate",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function seedProfile(userId: string | null): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.candidateProfiles).values({
    id,
    organizationId: orgId,
    userId,
    fields: {},
    source: userId === null ? "roster" : "account",
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;
  const now = new Date();
  orgId = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Binding Org",
    displayName: "Binding Org",
    slug: `s4b-bind-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  ctx = createContext(orgId);
}, 120_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("candidateRepo binding CAS (real PostgreSQL, #645 D2)", () => {
  it("binds only from UNBOUND; the second binder loses the CAS", async () => {
    const repo = createCandidateRepo(db);
    const profileId = await seedProfile(null);
    const userA = await seedUser("A");
    const userB = await seedUser("B");

    const winner = await repo.bindUser(ctx, profileId, userA, new Date());
    expect(winner!.userId).toBe(userA);

    // The profile is now bound: a concurrent bind loses via CAS (null) —
    // no second writer can silently override the first.
    expect(await repo.bindUser(ctx, profileId, userB, new Date())).toBeNull();
  });

  it("bind to an account that already owns a profile in this org fails with 23505 (identity conflict)", async () => {
    const repo = createCandidateRepo(db);
    const takenUser = await seedUser("Taken");
    await seedProfile(takenUser); // the account already has a profile
    const unboundProfile = await seedProfile(null);

    await expect(
      repo.bindUser(ctx, unboundProfile, takenUser, new Date()),
    ).rejects.toSatisfy((err: unknown) => {
      const code = pgCode(err);
      return code === "23505";
    });
  });

  it("unbind CAS pins the previous account: a stale previousUserId loses", async () => {
    const repo = createCandidateRepo(db);
    const profileId = await seedProfile(null);
    const userA = await seedUser("A");
    const userB = await seedUser("B");

    await repo.bindUser(ctx, profileId, userA, new Date());
    // Someone rebinds to B first; the stale unbind(A) must lose.
    await repo.rebindUser(ctx, profileId, userA, userB, new Date());
    expect(await repo.unbindUser(ctx, profileId, userA, new Date())).toBeNull();
    expect((await repo.findById(ctx, profileId))!.userId).toBe(userB);

    // Unbinding with the CURRENT pointer wins.
    const unbound = await repo.unbindUser(ctx, profileId, userB, new Date());
    expect(unbound!.userId).toBeNull();
  });

  it("rebind CAS pins the previous account: a concurrent rebind loses", async () => {
    const repo = createCandidateRepo(db);
    const profileId = await seedProfile(null);
    const userA = await seedUser("A");
    const userB = await seedUser("B");
    const userC = await seedUser("C");

    await repo.bindUser(ctx, profileId, userA, new Date());
    const winner = await repo.rebindUser(
      ctx,
      profileId,
      userA,
      userB,
      new Date(),
    );
    expect(winner!.userId).toBe(userB);
    // A second rebind still naming A (stale) loses.
    expect(
      await repo.rebindUser(ctx, profileId, userA, userC, new Date()),
    ).toBeNull();
    expect((await repo.findById(ctx, profileId))!.userId).toBe(userB);
  });

  it("the composite (organization_id, user_id) FK rejects a cross-org binding at the database", async () => {
    const otherOrgId = randomUUID();
    const now = new Date();
    await db.insert(schema.organizations).values({
      id: otherOrgId,
      name: "Binding Foreign Org",
      displayName: "Binding Foreign Org",
      slug: `s4b-bind-foreign-${otherOrgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    // The users.id single-column FK alone would accept this account; the
    // composite FK is the DB-level org-bound authority.
    const foreignUserId = await seedUser("Foreign", otherOrgId);

    await expect(
      db.insert(schema.candidateProfiles).values({
        id: randomUUID(),
        organizationId: orgId,
        userId: foreignUserId,
        fields: {},
        source: "roster",
        createdAt: now,
        updatedAt: now,
      }),
    ).rejects.toSatisfy((err: unknown) => pgCode(err) === "23503");
  });
});
