import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { createDatabase } from "@exam/db/database";
import { setTransactionRetryLogger } from "@exam/db/types";
import type { Database } from "@exam/db/types";
import { getRuntimeConfig } from "../config/runtimeConfig.js";
import { AUDIT_DRAIN_TIMEOUT_MS } from "./auditLifecycle.js";
import {
  installCapacityResearchInstrumentation,
  isCapacityResearchEnabled,
} from "../lib/capacityResearch.js";

declare module "fastify" {
  interface FastifyInstance {
    db: Database;
  }
}

/**
 * Fastify plugin that creates a database connection from runtime config
 * and decorates the Fastify instance with a `db` property for use by
 * repository functions throughout the application.
 */
const dbPlugin: FastifyPluginAsync = async (fastify) => {
  const { database } = getRuntimeConfig();
  // #1109: the bounded-failure budget (connect timeout, server-side
  // statement_timeout, client-side dispatch deadline) is passed from runtime
  // config so every outage family rejects deterministically inside the API
  // budget instead of hanging until the gateway times out.
  const conn = await createDatabase(database.url, undefined, {
    connectTimeoutMs: database.connectTimeoutMs,
    statementTimeoutMs: database.statementTimeoutMs,
    queryDeadlineMs: database.queryDeadlineMs,
  });
  // RESEARCH ONLY (#550): observation wrapper, inert unless CAPACITY_RESEARCH=1.
  if (isCapacityResearchEnabled()) {
    installCapacityResearchInstrumentation(conn.sql);
  }
  fastify.decorate<Database>("db", conn.db);
  // Retry observability (#800 PR-B, #1006): transaction retries anywhere in
  // the process surface as structured warns on the Fastify logger. Wired once
  // per process. This ROOT logger is intentionally not request-scoped, so a
  // call site that owns a trusted identity passes it explicitly through the
  // executeInTransaction options (#1006) — no ambient/ALS correlation.
  setTransactionRetryLogger(fastify.log);
  fastify.addHook("onClose", async () => {
    await conn.sql.end({ timeout: Math.ceil(AUDIT_DRAIN_TIMEOUT_MS / 1000) });
  });
};

export default fp(dbPlugin);
