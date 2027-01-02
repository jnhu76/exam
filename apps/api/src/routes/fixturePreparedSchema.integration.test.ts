import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createPostgresDatabase } from "@exam/db/postgres";
import { createOrganizationRepo } from "@exam/db/repository/organizationRepo";
import { schema } from "@exam/db/schema/pg";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import type { RequestContext } from "@exam/domain";
import { isWorkerDatabaseMode } from "./testDatabase.js";
import {
  buildTestApp,
  prepareSharedTestSchema,
  type TestContext,
} from "./testHelpers.js";
import {
  getFixturePreparationCounters,
  resetFixturePreparationCounters,
} from "../testing/fixtureInstrumentation.js";

const noopPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.get("/ping", async () => ({ ok: true }));
};

function systemContext(ctx: TestContext): RequestContext {
  return {
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    role: "Admin",
    permissions: [],
    sessionId: "prepared-schema-test",
  };
}

async function insertMarkerOrg(ctx: TestContext): Promise<string> {
  const repo = createOrganizationRepo(ctx.db);
  const org = await repo.create(systemContext(ctx), {
    name: `prepared-marker-${randomUUID().slice(0, 8)}`,
    displayName: "Prepared Marker Org",
    slug: `prepared-marker-${randomUUID().slice(0, 8)}`,
  });
  return org.id;
}

async function markerExists(ctx: TestContext, orgId: string): Promise<boolean> {
  const rows = await ctx.db
    .select({ id: schema.organizations.id })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  return rows.length === 1;
}

describe("RED-12 prepared schema explicit preparation contract", () => {
  it("RED-12: multiple buildTestApp calls share one preparation — exactly one create/reset+migrate+seed, no data wipe across in-file builds, dispose drops once in any order", async () => {
    resetFixturePreparationCounters();
    const worker = isWorkerDatabaseMode();
    const prepared = await prepareSharedTestSchema({
      namespace: "api-prepared-reuse",
    });
    const afterPrepare = getFixturePreparationCounters();
    if (worker) {
      expect(afterPrepare.resetPostgres).toBe(1);
      expect(afterPrepare.migrate).toBe(0);
      expect(afterPrepare.createSchema).toBe(0);
      expect(afterPrepare.seed).toBe(1);
      expect(afterPrepare.dropSchema).toBe(0);
    } else {
      expect(afterPrepare.createSchema).toBe(1);
      expect(afterPrepare.migrate).toBe(1);
      expect(afterPrepare.seed).toBe(1);
      expect(afterPrepare.resetPostgres).toBe(0);
      expect(afterPrepare.dropSchema).toBe(0);
    }
    expect(prepared.kind).toBe("prepared-test-schema");
    expect(prepared.preparation.migrated).toBe(true);
    expect(prepared.preparation.seeded).toBe(true);

    const ctx1 = await buildTestApp(noopPlugin, { preparedSchema: prepared });
    expect(getFixturePreparationCounters()).toEqual(afterPrepare);
    const markerOrgId = await insertMarkerOrg(ctx1);

    // Second app over the same prepared schema: no preparation, sees the data.
    const ctx2 = await buildTestApp(noopPlugin, { preparedSchema: prepared });
    expect(getFixturePreparationCounters()).toEqual(afterPrepare);
    expect(await markerExists(ctx2, markerOrgId)).toBe(true);

    // Cleanup order independence: dispose ctx2 before ctx1, then a third app
    // still sees the same prepared facts (no in-file reset/TRUNCATE/DROP).
    await ctx2.cleanup();
    await ctx1.cleanup();
    expect(getFixturePreparationCounters()).toEqual(afterPrepare);

    const ctx3 = await buildTestApp(noopPlugin, { preparedSchema: prepared });
    expect(getFixturePreparationCounters()).toEqual(afterPrepare);
    expect(await markerExists(ctx3, markerOrgId)).toBe(true);
    await ctx3.cleanup();
    expect(getFixturePreparationCounters()).toEqual(afterPrepare);

    await prepared.dispose();
    const afterDispose = getFixturePreparationCounters();
    if (worker) {
      expect(afterDispose.dropSchema).toBe(0);
    } else {
      expect(afterDispose.dropSchema).toBe(1);
    }
    expect(afterDispose.createSchema).toBe(afterPrepare.createSchema);
    expect(afterDispose.migrate).toBe(afterPrepare.migrate);
    expect(afterDispose.seed).toBe(afterPrepare.seed);
    expect(afterDispose.resetPostgres).toBe(afterPrepare.resetPostgres);
    // Repeated dispose shares the completed outcome (no second DROP).
    await prepared.dispose();
    expect(getFixturePreparationCounters()).toEqual(afterDispose);
  }, 60_000);

  it("RED-12: a plain caller-owned schemaName never skips migrate/seed and is never dropped by the fixture", async () => {
    const iso = await setupIsolatedTestDb({
      namespace: "api-plain-schema-pilot",
      databaseUrl: resolveTestDbUrl(),
    });
    resetFixturePreparationCounters();
    try {
      const ctxA = await buildTestApp(noopPlugin, {
        schemaName: iso.schemaName,
      });
      const afterA = getFixturePreparationCounters();
      expect(afterA.createSchema).toBe(0);
      expect(afterA.migrate).toBe(1);
      expect(afterA.seed).toBe(1);
      expect(afterA.dropSchema).toBe(0);
      const markerOrgId = await insertMarkerOrg(ctxA);
      await ctxA.cleanup();
      expect(getFixturePreparationCounters().dropSchema).toBe(0);

      // schemaName is still present for the second build, yet preparation is
      // NOT skipped merely because a schema name was supplied.
      const ctxB = await buildTestApp(noopPlugin, {
        schemaName: iso.schemaName,
      });
      const afterB = getFixturePreparationCounters();
      expect(afterB.migrate).toBe(2);
      expect(afterB.seed).toBe(2);
      expect(afterB.dropSchema).toBe(0);
      expect(await markerExists(ctxB, markerOrgId)).toBe(true);
      await ctxB.cleanup();
      expect(getFixturePreparationCounters().dropSchema).toBe(0);

      // Caller-owned schema still exists after fixture cleanups.
      const admin = await createPostgresDatabase(resolveTestDbUrl());
      try {
        const rows = await admin.sql`
          SELECT schema_name FROM information_schema.schemata
          WHERE schema_name = ${iso.schemaName}
        `;
        expect(rows).toHaveLength(1);
      } finally {
        await admin.sql.end();
      }
    } finally {
      await iso.cleanupStrict();
    }
  }, 60_000);
});
