import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createPostgresDatabase } from "@exam/db/postgres";
import { createOrganizationRepo } from "@exam/db/repository/organizationRepo";
import { schema } from "@exam/db/schema/pg";
import type { Database } from "@exam/db/types";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { cleanupOrganizationTestData } from "@exam/db/testCleanup";
import type { RequestContext } from "@exam/domain";
import { AuditWriteRejectedError } from "../plugins/auditLifecycle.js";
import {
  hasAbandonedLoopWork,
  raceLoopShutdown,
  subscribeLoopWorkChanges,
} from "../lib/loopShutdown.js";
import { FixtureQuiescenceBlockedError } from "../testing/fixtureLifecycle.js";
import {
  buildTestApp,
  rebuildAppOnSameDb,
  type TestContext,
} from "./testHelpers.js";

interface Gate {
  promise: Promise<void>;
  resolve: () => void;
}

function gate(): Gate {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface SuspendedWriteState {
  orgId: string;
  profileId: string;
  entered: Gate;
  release: Gate;
  outcome?: { ok: boolean; code?: string };
}

interface DerivedJobState {
  orgId: string;
  profileId: string;
  entered: Gate;
  release: Gate;
  written: Gate;
  promise?: Promise<unknown>;
}

interface DerivedTreeState {
  orgId: string;
  profileId: string;
  rootEntered: Gate;
  rootRelease: Gate;
  childEntered: Gate;
  childRelease: Gate;
  childCompleted: Gate;
  childError?: unknown;
  promise?: Promise<unknown>;
}

interface AuditDerivedState {
  orgId: string;
  derivedEntered: Gate;
  release: Gate;
  derivedWritten: Gate;
  auditRuns: number;
  auditErrors: unknown[];
  auditRejected: unknown[];
  promise?: Promise<unknown>;
}

interface LateContinuationState {
  orgId: string;
  marker: string;
  started: Gate;
  release: Gate;
  done: Gate;
  outcome?: { ok: boolean; code?: string; name?: string };
}

interface RouteState {
  suspended: SuspendedWriteState | null;
  derived: DerivedJobState | null;
  derivedTree: DerivedTreeState | null;
  auditDerived: AuditDerivedState | null;
  late: LateContinuationState | null;
  pingCount: number;
}

function freshRouteState(): RouteState {
  return {
    suspended: null,
    derived: null,
    derivedTree: null,
    auditDerived: null,
    late: null,
    pingCount: 0,
  };
}

function errorChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current !== undefined; depth += 1) {
    chain.push(current);
    if (typeof current === "object" && current !== null && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return chain;
}

function errorCode(err: unknown): string | undefined {
  for (const item of errorChain(err)) {
    if (
      typeof item === "object" &&
      item !== null &&
      "code" in item &&
      typeof (item as { code?: unknown }).code === "string"
    ) {
      return (item as { code: string }).code;
    }
  }
  return undefined;
}

function errorName(err: unknown): string | undefined {
  const errors = errorChain(err).filter(
    (item): item is Error => item instanceof Error,
  );
  return errors.at(-1)?.name;
}

interface FixtureTestHarness {
  state: RouteState;
  reset(): void;
  plugin: FastifyPluginAsync;
}

function createFixtureTestHarness(): FixtureTestHarness {
  const harness: FixtureTestHarness = {
    state: freshRouteState(),
    reset() {
      harness.state = freshRouteState();
    },
    plugin: async (fastify) => {
      fastify.post("/test/suspend-write", async (_request, reply) => {
        const suspended = harness.state.suspended;
        if (!suspended) {
          return reply
            .code(500)
            .send({ error: "no suspended write configured" });
        }
        suspended.entered.resolve();
        await suspended.release.promise;
        try {
          await fastify.db.insert(schema.candidateProfiles).values({
            id: suspended.profileId,
            organizationId: suspended.orgId,
            userId: null,
            fields: {},
            source: "provisional",
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          suspended.outcome = { ok: true };
          return { ok: true };
        } catch (err) {
          const code = errorCode(err);
          suspended.outcome = { ok: false, ...(code ? { code } : {}) };
          return reply.code(500).send({ ok: false, code: code ?? null });
        }
      });

      fastify.post("/test/derived", async () => {
        const derived = harness.state.derived;
        if (!derived) throw new Error("no derived job configured");
        derived.entered.resolve();
        const promise = fastify.fixtureLifecycle.run(
          "derived-job",
          async () => {
            await derived.release.promise;
            await fastify.db.insert(schema.candidateProfiles).values({
              id: derived.profileId,
              organizationId: derived.orgId,
              userId: null,
              fields: {},
              source: "provisional",
              createdAt: new Date(),
              updatedAt: new Date(),
            });
            derived.written.resolve();
          },
        );
        derived.promise = promise;
        promise.catch(() => {});
        return { accepted: true };
      });

      fastify.post("/test/derived-tree", async () => {
        const tree = harness.state.derivedTree;
        if (!tree) throw new Error("no derived tree configured");
        const promise = fastify.fixtureLifecycle.run(
          "derived-root",
          async () => {
            tree.rootEntered.resolve();
            await tree.rootRelease.promise;
            try {
              await fastify.fixtureLifecycle.run("derived-child", async () => {
                tree.childEntered.resolve();
                await tree.childRelease.promise;
                await fastify.db.insert(schema.candidateProfiles).values({
                  id: tree.profileId,
                  organizationId: tree.orgId,
                  userId: null,
                  fields: {},
                  source: "provisional",
                  createdAt: new Date(),
                  updatedAt: new Date(),
                });
                tree.childCompleted.resolve();
              });
            } catch (err) {
              tree.childError = err;
              throw err;
            }
          },
        );
        tree.promise = promise;
        promise.catch(() => {});
        return { accepted: true };
      });

      fastify.post("/test/audit-and-derived", async () => {
        const audit = harness.state.auditDerived;
        if (!audit) throw new Error("no audit-derived task configured");
        fastify.auditWrites.schedule(
          async () => {
            audit.auditRuns += 1;
          },
          (err) => {
            audit.auditRejected.push(err);
          },
        );
        const promise = fastify.fixtureLifecycle.run(
          "audit-derived-job",
          async () => {
            audit.derivedEntered.resolve();
            await audit.release.promise;
            await fastify.db
              .update(schema.organizations)
              .set({ displayName: "derived-write" })
              .where(eq(schema.organizations.id, audit.orgId));
            audit.derivedWritten.resolve();
          },
        );
        audit.promise = promise;
        promise.catch(() => {});
        return { scheduled: true };
      });

      fastify.post("/test/late-continuation", async () => {
        const late = harness.state.late;
        if (!late) throw new Error("no late continuation configured");
        void (async () => {
          late.started.resolve();
          await late.release.promise;
          try {
            await fastify.db
              .update(schema.organizations)
              .set({ displayName: late.marker })
              .where(eq(schema.organizations.id, late.orgId));
            late.outcome = { ok: true };
          } catch (err) {
            const code = errorCode(err);
            const name = errorName(err);
            late.outcome = {
              ok: false,
              ...(code !== undefined ? { code } : {}),
              ...(name !== undefined ? { name } : {}),
            };
          } finally {
            late.done.resolve();
          }
        })();
        return { accepted: true };
      });

      fastify.get("/test/ping", async () => {
        harness.state.pingCount += 1;
        return { ok: true };
      });
    },
  };
  return harness;
}

function systemContext(ctx: TestContext): RequestContext {
  return {
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    role: "Admin",
    permissions: [],
    sessionId: "fixture-lifecycle-test",
  };
}

async function createTempOrg(ctx: TestContext, label: string) {
  const repo = createOrganizationRepo(ctx.db);
  return repo.create(systemContext(ctx), {
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: `Temp Org ${label}`,
    slug: `${label}-${randomUUID().slice(0, 8)}`,
  });
}

async function orgDisplayName(
  db: Database,
  orgId: string,
): Promise<string | undefined> {
  const rows = await db
    .select({ displayName: schema.organizations.displayName })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  return rows[0]?.displayName;
}

async function schemaExists(schemaName: string): Promise<boolean> {
  const admin = await createPostgresDatabase(resolveTestDbUrl());
  try {
    const rows = await admin.sql`
      SELECT schema_name FROM information_schema.schemata
      WHERE schema_name = ${schemaName}
    `;
    return rows.length === 1;
  } finally {
    await admin.sql.end();
  }
}

describe("fixture lifecycle quiescence integration (RED-01..RED-07)", () => {
  const harness = createFixtureTestHarness();
  let ctx: TestContext;

  beforeEach(() => {
    harness.reset();
  });

  beforeAll(async () => {
    ctx = await buildTestApp(harness.plugin);
  }, 60_000);

  afterAll(async () => {
    await ctx.cleanup();
  }, 30_000);

  it("RED-01: suspended HTTP write blocks destructive reset and cleanup; DELETE never enters and release/retry succeeds", async () => {
    const localHarness = createFixtureTestHarness();
    const localCtx = await buildTestApp(localHarness.plugin);
    const tempOrg = await createTempOrg(localCtx, "red01");
    const profileId = randomUUID();
    const entered = gate();
    const release = gate();
    localHarness.state.suspended = {
      orgId: tempOrg.id,
      profileId,
      entered,
      release,
    };
    const requestPromise = localCtx.app.inject({
      method: "POST",
      url: "/api/test/suspend-write",
    });
    await entered.promise;

    // HTTP token is live; audit drain does not create or remove admission.
    const audit = await localCtx.drainAuditWrites();
    expect(audit.timedOut).toBe(false);

    let destructiveEntered = false;
    const blockedReset = localCtx.withQuiescentReset(
      "red01-org-cleanup",
      async ({ db }) => {
        destructiveEntered = true;
        await cleanupOrganizationTestData(db, tempOrg.id);
      },
      { timeoutMs: 0 },
    );
    await expect(blockedReset).rejects.toBeInstanceOf(
      FixtureQuiescenceBlockedError,
    );
    expect(destructiveEntered).toBe(false);
    await blockedReset.catch((err: unknown) => {
      expect(err).toBeInstanceOf(FixtureQuiescenceBlockedError);
      const details = (err as FixtureQuiescenceBlockedError).details;
      expect(details.pendingWork.map((w) => w.kind)).toContain("http");
    });

    // Pressure on the dispose/cleanup path must also refuse before releasing
    // any resource while the request is outstanding.
    const blockedCleanup = localCtx.cleanup({ timeoutMs: 0 });
    await expect(blockedCleanup).rejects.toBeInstanceOf(
      FixtureQuiescenceBlockedError,
    );
    expect(localCtx.lifecycle.state).toBe("blocked");
    // Admission is closed; the app was not closed (still answers with 503).
    const closedProbe = localCtx.app.inject({
      method: "GET",
      url: "/api/test/ping",
    });
    expect((await closedProbe).statusCode).toBe(503);
    expect(localHarness.state.pingCount).toBe(0);
    // Admission remains closed after the blocked cleanup; the raw DB
    // capability is not reachable outside a quiescence-gated reset. The
    // destructive callback spy proved DELETE never entered.

    release.resolve();
    const response = await requestPromise;
    expect(response.statusCode).toBe(200);
    expect(localHarness.state.suspended.outcome).toEqual({ ok: true });

    // Retry after settlement: quiescence is proven and disposal reclaims the
    // fixture (owned schema dropped when topology owns one).
    const schemaName = localCtx.schemaName;
    await localCtx.cleanup();
    expect(localCtx.lifecycle.state).toBe("disposed");
    if (schemaName) {
      expect(await schemaExists(schemaName)).toBe(false);
    }
  }, 60_000);

  it("RED-01 (old unguarded path witness): cleanup racing a suspended write deletes the parent and the late write fails with FK 23503", async () => {
    const tempOrg = await createTempOrg(ctx, "red01-old");
    const profileId = randomUUID();
    const entered = gate();
    const release = gate();
    harness.state.suspended = {
      orgId: tempOrg.id,
      profileId,
      entered,
      release,
    };
    const requestPromise = ctx.app.inject({
      method: "POST",
      url: "/api/test/suspend-write",
    });
    await entered.promise;

    // Old code path: destructive cleanup called directly with no quiescence
    // gate while the HTTP request is in flight.
    await cleanupOrganizationTestData(ctx.db, tempOrg.id);

    release.resolve();
    const response = await requestPromise;
    expect(response.statusCode).toBe(500);
    expect(harness.state.suspended.outcome).toEqual({
      ok: false,
      code: "23503",
    });
  });

  it("RED-02 (COMMIT): an open real PostgreSQL transaction blocks reset until COMMIT settles and the committed fact is visible before reset", async () => {
    const tempOrg = await createTempOrg(ctx, "red02-commit");
    const txEntered = gate();
    const txRelease = gate();
    const txPromise = ctx.db.transaction(async (tx) => {
      await tx
        .update(schema.organizations)
        .set({ displayName: "commit-marker" })
        .where(eq(schema.organizations.id, tempOrg.id));
      txEntered.resolve();
      await txRelease.promise;
    });
    txPromise.catch(() => {});
    await txEntered.promise;

    let resetEntered = false;
    const blocked = ctx.withQuiescentReset(
      "red02-commit-reset",
      async ({ db }) => {
        resetEntered = true;
        return orgDisplayName(db, tempOrg.id);
      },
      { timeoutMs: 0 },
    );
    await expect(blocked).rejects.toBeInstanceOf(FixtureQuiescenceBlockedError);
    expect(resetEntered).toBe(false);
    await blocked.catch((err: unknown) => {
      const details = (err as FixtureQuiescenceBlockedError).details;
      expect(details.pendingWork.map((w) => w.kind)).toContain(
        "db-transaction",
      );
    });

    txRelease.resolve();
    await txPromise;
    let observedName: string | undefined;
    await ctx.withQuiescentReset(
      "red02-commit-reset",
      async ({ db }) => {
        observedName = await orgDisplayName(db, tempOrg.id);
      },
      { timeoutMs: 0 },
    );
    expect(observedName).toBe("commit-marker");
    await ctx.cleanupOrganizationData(tempOrg.id);
  });

  it("RED-02 (ROLLBACK): an open real PostgreSQL transaction blocks reset; after ROLLBACK settles the rolled-back write is absent", async () => {
    const tempOrg = await createTempOrg(ctx, "red02-rollback");
    const txEntered = gate();
    const txRelease = gate();
    const rollbackBoom = new Error("intentional rollback");
    const txPromise = ctx.db.transaction(async (tx) => {
      await tx
        .update(schema.organizations)
        .set({ displayName: "rolled-back-marker" })
        .where(eq(schema.organizations.id, tempOrg.id));
      txEntered.resolve();
      await txRelease.promise;
      throw rollbackBoom;
    });
    txPromise.catch(() => {});
    await txEntered.promise;

    let resetEntered = false;
    const blocked = ctx.withQuiescentReset(
      "red02-rollback-reset",
      () => {
        resetEntered = true;
      },
      { timeoutMs: 0 },
    );
    await expect(blocked).rejects.toBeInstanceOf(FixtureQuiescenceBlockedError);
    expect(resetEntered).toBe(false);

    txRelease.resolve();
    await expect(txPromise).rejects.toBe(rollbackBoom);
    let observedName: string | undefined;
    await ctx.withQuiescentReset(
      "red02-rollback-reset",
      async ({ db }) => {
        observedName = await orgDisplayName(db, tempOrg.id);
      },
      { timeoutMs: 0 },
    );
    expect(observedName).toBe(`Temp Org red02-rollback`);
    await ctx.cleanupOrganizationData(tempOrg.id);
  });

  it("RED-03: after the HTTP response returned and audit work drained, a pending derived task still blocks cleanup (HTTP active count alone is insufficient)", async () => {
    const tempOrg = await createTempOrg(ctx, "red03");
    const profileId = randomUUID();
    const derivedEntered = gate();
    const release = gate();
    const derivedWritten = gate();
    const auditState: AuditDerivedState = {
      orgId: tempOrg.id,
      derivedEntered,
      release,
      derivedWritten,
      auditRuns: 0,
      auditErrors: [],
      auditRejected: [],
    };
    harness.state.auditDerived = auditState;
    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/test/audit-and-derived",
    });
    expect(response.statusCode).toBe(200);
    await derivedEntered.promise;
    await ctx.drainAuditWritesStrict();

    // HTTP token already released at response; audit token settled by drain.
    const pendingKinds = ctx.lifecycle
      .pendingWorkDescriptors()
      .map((w) => w.kind);
    expect(pendingKinds).not.toContain("http");
    expect(pendingKinds).not.toContain("audit-write");
    expect(pendingKinds).toContain("audit-derived-job");
    expect(auditState.auditRuns).toBe(1);
    expect(auditState.auditRejected).toEqual([]);

    let destructiveEntered = false;
    const blocked = ctx.withQuiescentReset(
      "red03-reset",
      async ({ db }) => {
        destructiveEntered = true;
        return orgDisplayName(db, tempOrg.id);
      },
      { timeoutMs: 0 },
    );
    await expect(blocked).rejects.toBeInstanceOf(FixtureQuiescenceBlockedError);
    expect(destructiveEntered).toBe(false);
    await blocked.catch((err: unknown) => {
      const details = (err as FixtureQuiescenceBlockedError).details;
      expect(details.pendingWork.map((w) => w.kind)).toEqual([
        "audit-derived-job",
      ]);
    });

    release.resolve();
    await auditState.promise;
    await auditState.derivedWritten.promise;
    let observedName: string | undefined;
    await ctx.withQuiescentReset(
      "red03-reset",
      async ({ db }) => {
        observedName = await orgDisplayName(db, tempOrg.id);
      },
      { timeoutMs: 0 },
    );
    expect(observedName).toBe("derived-write");
    await ctx.cleanupOrganizationData(tempOrg.id);
    void profileId;
  });

  it("RED-04: a late continuation from the old generation is rejected by the new generation and cannot write", async () => {
    const tempOrg = await createTempOrg(ctx, "red04");
    const started = gate();
    const release = gate();
    const done = gate();
    harness.state.late = {
      orgId: tempOrg.id,
      marker: "late-write-marker",
      started,
      release,
      done,
    };
    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/test/late-continuation",
    });
    expect(response.statusCode).toBe(200);
    await started.promise;

    // Old generation (1) task is untracked; reset may complete and advances
    // the generation while the continuation is still parked.
    const generationBefore = ctx.lifecycle.generation;
    await ctx.withQuiescentReset(
      "red04-reset",
      async ({ db }) => {
        await orgDisplayName(db, tempOrg.id);
      },
      { timeoutMs: 0 },
    );
    expect(ctx.lifecycle.generation).toBe(generationBefore + 1);

    release.resolve();
    await done.promise;
    expect(harness.state.late.outcome).toMatchObject({
      ok: false,
      name: "FixtureAdmissionClosedError",
    });
    const observedName = await ctx.db
      .select({ displayName: schema.organizations.displayName })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, tempOrg.id));
    expect(observedName[0]?.displayName).toBe(`Temp Org red04`);
    await ctx.cleanupOrganizationData(tempOrg.id);
  });

  it("RED-05: while quiescence waits, new external requests are rejected, legal derived work from an accepted task is still counted, and no deadlock occurs", async () => {
    const tempOrg = await createTempOrg(ctx, "red05");
    const profileId = randomUUID();
    const rootEntered = gate();
    const rootRelease = gate();
    const childEntered = gate();
    const childRelease = gate();
    const childCompleted = gate();
    harness.state.derivedTree = {
      orgId: tempOrg.id,
      profileId,
      rootEntered,
      rootRelease,
      childEntered,
      childRelease,
      childCompleted,
    };
    const accepted = await ctx.app.inject({
      method: "POST",
      url: "/api/test/derived-tree",
    });
    expect(accepted.statusCode).toBe(200);
    await rootEntered.promise;

    let resetEntered = false;
    const resetPromise = ctx.withQuiescentReset(
      "red05-admission",
      async ({ db }) => {
        resetEntered = true;
        await orgDisplayName(db, tempOrg.id);
      },
      { timeoutMs: 10_000 },
    );
    expect(ctx.lifecycle.state).toBe("quiescing");

    // New external request must not enter any route handler.
    const rejected = await ctx.app.inject({
      method: "GET",
      url: "/api/test/ping",
    });
    expect(rejected.statusCode).toBe(503);
    expect(rejected.json()).toMatchObject({
      code: "FIXTURE_ADMISSION_CLOSED",
    });
    expect(harness.state.pingCount).toBe(0);

    // New root audit writes are rejected with the typed admission error.
    let auditRejection: unknown;
    ctx.app.auditWrites.schedule(
      async () => {},
      (error: unknown) => {
        auditRejection = error;
      },
    );
    expect(auditRejection).toBeInstanceOf(AuditWriteRejectedError);

    // The accepted task's legal derived work is admitted while quiescing and
    // kept in the quiescence accounting.
    rootRelease.resolve();
    await childEntered.promise;
    expect(resetEntered).toBe(false);
    const pendingKinds = ctx.lifecycle
      .pendingWorkDescriptors()
      .map((w) => w.kind);
    expect(pendingKinds).toContain("derived-child");
    expect(ctx.lifecycle.state).toBe("quiescing");

    childRelease.resolve();
    await harness.state.derivedTree.promise;
    await resetPromise;
    expect(resetEntered).toBe(true);
    expect(ctx.lifecycle.state).toBe("active");
    const profileRows = await ctx.db
      .select({ id: schema.candidateProfiles.id })
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, profileId));
    expect(profileRows).toHaveLength(1);
    await ctx.cleanupOrganizationData(tempOrg.id);
  });

  it("RED-06: two Fastify apps sharing one DB — cleanup of the fixture is blocked while the other app holds a write and does not destroy it", async () => {
    const localHarness = createFixtureTestHarness();
    const localCtx = await buildTestApp(localHarness.plugin);
    const secondApp = await rebuildAppOnSameDb(localCtx, localHarness.plugin);
    const tempOrg = await createTempOrg(localCtx, "red06");
    const profileId = randomUUID();
    const entered = gate();
    const release = gate();
    localHarness.state.suspended = {
      orgId: tempOrg.id,
      profileId,
      entered,
      release,
    };
    const requestPromise = secondApp.inject({
      method: "POST",
      url: "/api/test/suspend-write",
    });
    await entered.promise;

    const blocked = localCtx.cleanup({ timeoutMs: 0 });
    await expect(blocked).rejects.toBeInstanceOf(FixtureQuiescenceBlockedError);
    expect(localCtx.lifecycle.state).toBe("blocked");
    // The second app is still alive (admission closed => 503, not closed).
    const probe = await secondApp.inject({
      method: "GET",
      url: "/api/test/ping",
    });
    expect(probe.statusCode).toBe(503);
    expect(localHarness.state.pingCount).toBe(0);

    release.resolve();
    const response = await requestPromise;
    expect(response.statusCode).toBe(200);
    expect(localHarness.state.suspended.outcome).toEqual({ ok: true });

    await localCtx.cleanup({ timeoutMs: 0 });
    expect(localCtx.lifecycle.state).toBe("disposed");
  });

  it("RED-07: an abandoned background tick holding a real DB transaction blocks pool release and schema drop until it actually settles; shutdown verdict stays bounded", async () => {
    const localHarness = createFixtureTestHarness();
    const localCtx = await buildTestApp(localHarness.plugin);
    const tickEntered = gate();
    const tickRelease = gate();
    let tickError: unknown;
    const tickWork = localCtx.lifecycle.run("background-tick", async () => {
      try {
        // A genuine DB query and transaction keep the pool dependency real.
        await localCtx.db
          .select({ id: schema.organizations.id })
          .from(schema.organizations)
          .limit(1);
        tickEntered.resolve();
        await localCtx.db.transaction(async (tx) => {
          await tx
            .select({ id: schema.organizations.id })
            .from(schema.organizations)
            .limit(1);
          await tickRelease.promise;
        });
      } catch (err) {
        tickError = err;
        throw err;
      }
    });
    tickWork.catch(() => {});
    await tickEntered.promise;

    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    let verdict: Awaited<ReturnType<typeof raceLoopShutdown>>;
    try {
      const verdictPromise = raceLoopShutdown({
        fastify: localCtx.app,
        inFlight: tickWork,
        messages: {
          clean: "tick clean",
          failed: "tick failed",
          abandoned: "tick abandoned",
        },
        abandonedKey: "red07-background-tick",
      });
      await vi.advanceTimersByTimeAsync(8_000);
      verdict = await verdictPromise;
    } finally {
      vi.useRealTimers();
    }
    expect(verdict.status).toBe("abandoned");
    expect(hasAbandonedLoopWork(localCtx.app)).toBe(true);
    expect(localCtx.lifecycle.activeWorkCount).toBeGreaterThan(0);

    const blocked = localCtx.cleanup({ timeoutMs: 0 });
    await expect(blocked).rejects.toBeInstanceOf(FixtureQuiescenceBlockedError);
    await blocked.catch((err: unknown) => {
      const details = (err as FixtureQuiescenceBlockedError).details;
      expect(details.pendingSources).toEqual([
        expect.objectContaining({ label: "abandoned-loop-work", pending: 1 }),
      ]);
    });
    expect(localCtx.lifecycle.state).toBe("blocked");
    // App not closed; pool not ended (the real transaction is still alive);
    // schema still present.
    const probe = await localCtx.app.inject({
      method: "GET",
      url: "/api/test/ping",
    });
    expect(probe.statusCode).toBe(503);
    const schemaName = localCtx.schemaName;
    if (localCtx.topology === "file-schema" && schemaName) {
      expect(await schemaExists(schemaName)).toBe(true);
    }

    const settledSignal = new Promise<void>((resolve) => {
      const unsubscribe = subscribeLoopWorkChanges(() => {
        if (!hasAbandonedLoopWork(localCtx.app)) {
          unsubscribe();
          resolve();
        }
      });
    });
    tickRelease.resolve();
    await tickWork;
    await settledSignal;
    expect(tickError).toBeUndefined();
    expect(hasAbandonedLoopWork(localCtx.app)).toBe(false);

    await localCtx.cleanup();
    expect(localCtx.lifecycle.state).toBe("disposed");
    if (schemaName) {
      expect(await schemaExists(schemaName)).toBe(false);
    }
  }, 60_000);
});
