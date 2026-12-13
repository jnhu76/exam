import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import candidateRoutes from "../candidate.js";

/**
 * S2 candidate-directory scope (ADR-030 D1 / D2 / D6).
 *
 * The institution's DEFAULT candidate directory and its search are the
 * account-source directory only: roster-source profiles belong to a specific
 * exam's roster view (later slice) and have no searchable account fields.
 * PATCH-by-id still accepts an unbound roster profile: identity fields follow
 * live-profile semantics, while account-level attributes are rejected
 * explicitly (409) instead of silently dropped, and the response carries a
 * null userId with the established placeholder identity.
 */

const NOW = new Date();

type Db = TestContext["db"];

async function insertAccountUser(
  db: Db,
  organizationId: string,
  name: string,
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.users).values({
    id,
    organizationId,
    username: `s2-dir-${id}`,
    passwordHash: "hash",
    name,
    role: "Candidate",
    isActive: true,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertProfile(
  db: Db,
  arg: {
    organizationId: string;
    userId: string | null;
    fields?: Record<string, unknown>;
  },
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.candidateProfiles).values({
    id,
    organizationId: arg.organizationId,
    userId: arg.userId,
    fields: arg.fields ?? {},
    source: arg.userId === null ? "roster" : "account",
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

describe("S2 candidate directory source scope", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildTestApp(candidateRoutes);
    await ctx.db.insert(schema.candidateFields).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      name: "studentNo",
      label: "学号",
      fieldType: "text",
      required: true,
      unique: true,
      sortOrder: 0,
      createdAt: NOW,
    });
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it("default candidate directory lists account source only; search never surfaces unbound profiles", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const alphaUserId = await insertAccountUser(
      db,
      orgId,
      "S2 Directory Account Alpha",
    );
    await insertProfile(db, { organizationId: orgId, userId: alphaUserId });
    await insertProfile(db, {
      organizationId: orgId,
      userId: null,
      fields: { studentNo: "S2-DIRECTORY-UNBOUND" },
    });

    const defaultList = await ctx.app.inject({
      method: "GET",
      url: "/api/candidates?pageSize=100",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(defaultList.statusCode).toBe(200);
    const accountRows = await db
      .select({ id: schema.candidateProfiles.id })
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, orgId),
          eq(schema.candidateProfiles.source, "account"),
        ),
      );
    expect(defaultList.json().total).toBe(accountRows.length);
    expect(
      defaultList
        .json()
        .items.every((item: { userId: string | null }) => item.userId !== null),
    ).toBe(true);

    const searchedAccount = await ctx.app.inject({
      method: "GET",
      url: `/api/candidates?pageSize=100&search=${encodeURIComponent("Directory Account Alpha")}`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(searchedAccount.statusCode).toBe(200);
    expect(searchedAccount.json().total).toBe(1);
    expect(searchedAccount.json().items[0].name).toBe(
      "S2 Directory Account Alpha",
    );

    const searchedUnbound = await ctx.app.inject({
      method: "GET",
      url: `/api/candidates?pageSize=100&search=${encodeURIComponent("S2-DIRECTORY-UNBOUND")}`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(searchedUnbound.statusCode).toBe(200);
    expect(searchedUnbound.json().total).toBe(0);
  });

  it("PATCH unbound profile projects null userId with source placeholders; account-level writes are rejected", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const unboundProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: null,
      fields: { studentNo: "S2-PATCH-BEFORE" },
    });

    const fieldsOnly = await ctx.app.inject({
      method: "PATCH",
      url: `/api/candidates/${unboundProfile}`,
      payload: { fields: { studentNo: "S2-PATCH-AFTER" } },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(fieldsOnly.statusCode).toBe(200);
    expect(fieldsOnly.json()).toMatchObject({
      id: unboundProfile,
      userId: null,
      name: "名册考生",
      username: `roster-${unboundProfile.slice(0, 8)}`,
      isActive: false,
      email: null,
      fields: { studentNo: "S2-PATCH-AFTER" },
    });

    const nameWrite = await ctx.app.inject({
      method: "PATCH",
      url: `/api/candidates/${unboundProfile}`,
      payload: { name: "Should Not Apply" },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(nameWrite.statusCode).toBe(409);
    expect(nameWrite.json().error.code).toBe("RESOURCE_CONFLICT");
    const [stored] = await db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, unboundProfile));
    expect(stored!.fields).toEqual({ studentNo: "S2-PATCH-AFTER" });
  });

  it("PATCH keeps the account-only projection unchanged", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const userId = await insertAccountUser(db, orgId, "S2 Patch Bound");
    const profileId = await insertProfile(db, {
      organizationId: orgId,
      userId,
    });
    const response = await ctx.app.inject({
      method: "PATCH",
      url: `/api/candidates/${profileId}`,
      payload: { name: "S2 Patch Bound Renamed" },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: profileId,
      userId,
      name: "S2 Patch Bound Renamed",
      username: expect.any(String),
      isActive: true,
    });
  });
});
