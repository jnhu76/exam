import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createOrganizationRepo } from "@exam/db/repository/organizationRepo";
import { schema } from "@exam/db/schema/pg";
import type { RequestContext } from "@exam/domain";
import { isWorkerDatabaseMode } from "./testDatabase.js";
import { buildTestApp, type TestContext } from "./testHelpers.js";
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
    sessionId: "worker-reset-test",
  };
}

describe("fixture topology reset boundary", () => {
  it("worker-database: first build per file resets exactly once; later builds in the same file do not wipe business data (file-schema: per-build isolated schema)", async () => {
    resetFixturePreparationCounters();
    const worker = isWorkerDatabaseMode();
    const ctx1 = await buildTestApp(noopPlugin);
    const afterFirst = getFixturePreparationCounters();
    if (worker) {
      expect(afterFirst.resetPostgres).toBe(1);
      expect(afterFirst.migrate).toBe(0);
      expect(afterFirst.createSchema).toBe(0);
      expect(afterFirst.seed).toBe(1);
    } else {
      expect(afterFirst.resetPostgres).toBe(0);
      expect(afterFirst.createSchema).toBe(1);
      expect(afterFirst.migrate).toBe(1);
      expect(afterFirst.seed).toBe(1);
    }

    const repo = createOrganizationRepo(ctx1.db);
    const markerOrg = await repo.create(systemContext(ctx1), {
      name: `worker-marker-${randomUUID().slice(0, 8)}`,
      displayName: "Worker Marker Org",
      slug: `worker-marker-${randomUUID().slice(0, 8)}`,
    });
    await ctx1.cleanup();

    const afterFirstCleanup = getFixturePreparationCounters();
    if (worker) {
      expect(afterFirstCleanup.dropSchema).toBe(0);
    } else {
      expect(afterFirstCleanup.dropSchema).toBe(1);
    }

    const ctx2 = await buildTestApp(noopPlugin);
    const afterSecond = getFixturePreparationCounters();
    if (worker) {
      // First-reset-per-file contract: the second buildTestApp in the same
      // file performs NO second reset and does not re-run migration.
      expect(afterSecond.resetPostgres).toBe(1);
      expect(afterSecond.migrate).toBe(0);
      expect(afterSecond.seed).toBe(2);
      // Business data from the first build survived the second build.
      const markerRows = await ctx2.db
        .select({ id: schema.organizations.id })
        .from(schema.organizations)
        .where(eq(schema.organizations.id, markerOrg.id));
      expect(markerRows).toHaveLength(1);
    } else {
      // File-schema topology owns a fresh schema per build; the prior
      // schema was dropped and data isolation is structural.
      expect(afterSecond.resetPostgres).toBe(0);
      expect(afterSecond.createSchema).toBe(2);
      expect(afterSecond.migrate).toBe(2);
      expect(afterSecond.seed).toBe(2);
    }
    await ctx2.cleanup();
  }, 60_000);
});
