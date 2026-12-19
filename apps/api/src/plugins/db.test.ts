import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";

const createDatabaseMock = vi.fn();
const sqlEndMock = vi.fn();

vi.mock("@exam/db/database", () => ({
  createDatabase: (...args: unknown[]) => createDatabaseMock(...args),
}));

async function loadDbPlugin() {
  const mod = await import("./db.js");
  const { resetRuntimeConfigForTest } =
    await import("../config/runtimeConfig.js");
  resetRuntimeConfigForTest();
  return mod.default;
}

function databaseConnectionMock() {
  return { db: {}, sql: { end: sqlEndMock } };
}

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("db plugin: uses runtimeConfig.database.url", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    createDatabaseMock.mockReset();
    sqlEndMock.mockReset();
    vi.resetModules();
  });

  // Per-mode URL RESOLUTION is owned by runtimeConfig's "database URL
  // resolution" matrix. One wiring row here proves the plugin forwards the
  // resolved URL WITH the #1109 bounded-failure budget (mechanism applied by
  // @exam/db from these values) and closes the pool; the ci row is the
  // wiring witness (it also covers the DATABASE_URL-unset edge and the close
  // call).

  it("APP_MODE=ci + TEST_DATABASE_URL set + DATABASE_URL unset uses TEST_DATABASE_URL with the DB budget", async () => {
    vi.stubEnv("APP_MODE", "ci");
    vi.stubEnv("TEST_DATABASE_URL", "postgresql://ci:ci@host:5432/ci_db");
    vi.stubEnv("DATABASE_URL", "");

    createDatabaseMock.mockResolvedValueOnce(databaseConnectionMock());
    const dbPlugin = await loadDbPlugin();
    const app = Fastify();
    await app.register(dbPlugin);
    await app.ready();

    expect(createDatabaseMock).toHaveBeenCalledWith(
      "postgresql://ci:ci@host:5432/ci_db",
      undefined,
      {
        connectTimeoutMs: 10_000,
        statementTimeoutMs: 30_000,
        queryDeadlineMs: 15_000,
      },
    );
    await app.close();
    expect(sqlEndMock).toHaveBeenCalledOnce();
  });

  it("production missing DATABASE_URL fails fast at config build", async () => {
    vi.stubEnv("APP_MODE", "production");
    vi.stubEnv("JWT_SECRET", "s");
    vi.stubEnv("CORS_ORIGIN", "https://example.com");
    vi.stubEnv("PUBLIC_WEB_ORIGIN", "https://example.com");
    vi.stubEnv("DATABASE_URL", "");

    const dbPlugin = await loadDbPlugin();
    const app = Fastify();
    await expect(app.register(dbPlugin)).rejects.toThrow(
      /DATABASE_URL is required in production/,
    );
  });

  it("drains accepted audit work before closing the database pool", async () => {
    vi.stubEnv("APP_MODE", "test");
    vi.stubEnv("TEST_DATABASE_URL", "postgresql://t:t@host:5432/test_db");
    const events: string[] = [];
    const gate = createDeferred();
    sqlEndMock.mockImplementationOnce(async () => {
      events.push("database-closed");
    });
    createDatabaseMock.mockResolvedValueOnce(databaseConnectionMock());
    const dbPlugin = await loadDbPlugin();
    const auditLifecyclePlugin = (await import("./auditLifecycle.js")).default;
    const app = Fastify();
    await app.register(dbPlugin);
    await app.register(auditLifecyclePlugin);
    await app.ready();
    app.auditWrites.schedule(async () => {
      await gate.promise;
      events.push("audit-finished");
    }, vi.fn());

    const close = app.close();
    for (let turn = 0; turn < 10 && !app.auditWrites.isDraining(); turn++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(app.auditWrites.isDraining()).toBe(true);
    expect(sqlEndMock).not.toHaveBeenCalled();

    gate.resolve();
    await close;
    expect(events).toEqual(["audit-finished", "database-closed"]);
  });
});
