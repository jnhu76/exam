import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createExternalIssuerRepo } from "./externalIssuerRepo.js";
import { schema } from "../schema/pg.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import type { Database } from "../types.js";

/**
 * External issuer storage (ADR-031 D3.1/D3.4/D12, #645, migration 0056) in
 * the REAL PostgreSQL store.
 *
 * `issuer_key` (= the token `iss`) is UNIQUE across the whole deployment and
 * deliberately NOT composite with the organization — the public launch
 * endpoint must resolve the issuer row before any organization anchor exists,
 * so one iss can never have two readings. `result_api_key_digest` is unique
 * only while present (partial UNIQUE ... WHERE NOT NULL). The display_name
 * read face backs audit-actor hydration (names replace raw ids, never the
 * other way round).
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

function pgConstraint(err: unknown): string | undefined {
  // postgres-js surfaces the constraint as `constraint_name` on the cause;
  // read both spellings like the command orchestrators do.
  let current: unknown = err;
  while (current && typeof current === "object") {
    const candidate = current as {
      constraint?: string;
      constraint_name?: string;
    };
    const constraint = candidate.constraint ?? candidate.constraint_name;
    if (constraint) return constraint;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

let db: Database;
let cleanup: (() => Promise<void>) | undefined;
let orgId: string;
let foreignOrgId: string;
let ctx: RequestContext;

const repo = () => createExternalIssuerRepo(db);

async function createOrganization(name: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.organizations).values({
    id,
    name,
    displayName: name,
    slug: `${name.toLowerCase().slice(0, 4)}-${id.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function createIssuerViaRepo(input: {
  organizationId: string;
  issuerKey: string;
  displayName?: string;
  resultApiKeyDigest?: string | null;
}): Promise<string> {
  const row = await repo().create(createContext(input.organizationId), {
    issuerKey: input.issuerKey,
    displayName: input.displayName ?? `Issuer ${input.issuerKey}`,
    algorithm: "RS256",
    publicKey: `-----BEGIN PUBLIC KEY-----\n${input.issuerKey}\n-----END PUBLIC KEY-----`,
    keyFingerprint: randomUUID().replace(/-/g, "").repeat(2),
    ...(input.resultApiKeyDigest !== undefined
      ? { resultApiKeyDigest: input.resultApiKeyDigest }
      : {}),
  });
  return row.id;
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;

  orgId = await createOrganization("Issuer Slice Org");
  foreignOrgId = await createOrganization("Issuer Foreign Org");
  ctx = createContext(orgId);
}, 120_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("externalIssuerRepo (0056)", () => {
  it("resolves the issuer by exact case-sensitive issuer_key and exposes its enabled status", async () => {
    const id = await createIssuerViaRepo({
      organizationId: orgId,
      issuerKey: "https://issuer.example.com",
    });

    const found = await repo().findByIssuerKey("https://issuer.example.com");
    expect(found?.id).toBe(id);
    expect(found?.status).toBe("enabled");
    expect(found?.organizationId).toBe(orgId);
    expect(found?.allowJit).toBe(false);

    // iss matching is exact and case-sensitive (D3.1): no case folding, no
    // trailing-slash tolerance — a different reading must not resolve.
    expect(
      await repo().findByIssuerKey("https://issuer.example.com/"),
    ).toBeNull();
    expect(
      await repo().findByIssuerKey("https://Issuer.Example.Com"),
    ).toBeNull();
  });

  it("keeps issuer_key unique across the whole deployment and names the constraint", async () => {
    await createIssuerViaRepo({
      organizationId: orgId,
      issuerKey: "https://dupe.example.com",
    });

    // A second ORGANIZATION may not claim the same iss either — deployment
    // wide, not per-org (D3.1).
    const rejected = await createIssuerViaRepo({
      organizationId: foreignOrgId,
      issuerKey: "https://dupe.example.com",
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(rejected)).toBe("23505");
    expect(pgConstraint(rejected)).toBe("external_issuers_issuer_key_unique");
  });

  it("keeps result_api_key_digest unique only while present", async () => {
    const first = await createIssuerViaRepo({
      organizationId: orgId,
      issuerKey: "https://pull-a.example.com",
      resultApiKeyDigest: randomUUID().replace(/-/g, "").repeat(2),
    });
    expect(first).toBeTruthy();

    const digest = (
      await db
        .select()
        .from(schema.externalIssuers)
        .where(eq(schema.externalIssuers.id, first))
    )[0]!.resultApiKeyDigest;
    expect(digest).not.toBeNull();

    const rejected = await createIssuerViaRepo({
      organizationId: orgId,
      issuerKey: "https://pull-b.example.com",
      resultApiKeyDigest: digest!,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(rejected)).toBe("23505");
    expect(pgConstraint(rejected)).toBe(
      "external_issuers_result_api_key_digest_unique",
    );

    // Absent digests are unbounded (partial UNIQUE ignores NULLs).
    await createIssuerViaRepo({
      organizationId: orgId,
      issuerKey: "https://pull-null-1.example.com",
      resultApiKeyDigest: null,
    });
    await createIssuerViaRepo({
      organizationId: orgId,
      issuerKey: "https://pull-null-2.example.com",
      resultApiKeyDigest: null,
    });
  });

  it("hydrates display names for audit actors and never fabricates entries", async () => {
    const issuerA = await createIssuerViaRepo({
      organizationId: orgId,
      issuerKey: "https://display-a.example.com",
      displayName: "Upstream A",
    });
    const issuerB = await createIssuerViaRepo({
      organizationId: orgId,
      issuerKey: "https://display-b.example.com",
      displayName: "Upstream B",
    });
    const unknownId = randomUUID();

    const names = await repo().listDisplayNamesByIds(ctx, [
      issuerA,
      issuerB,
      unknownId,
    ]);
    expect(names.get(issuerA)).toBe("Upstream A");
    expect(names.get(issuerB)).toBe("Upstream B");
    expect(names.has(unknownId)).toBe(false);
    expect(names.size).toBe(2);
  });

  it("locks the issuer row tenant-scoped for the launch/disable serialization points", async () => {
    const id = await createIssuerViaRepo({
      organizationId: orgId,
      issuerKey: "https://lock.example.com",
    });

    const locked = await repo().findByIdForUpdate(ctx, id);
    expect(locked?.id).toBe(id);
    expect(locked?.issuerKey).toBe("https://lock.example.com");

    const foreignCtx = createContext(foreignOrgId);
    expect(await repo().findByIdForUpdate(foreignCtx, id)).toBeNull();
  });
});
