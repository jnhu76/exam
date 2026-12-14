import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createExternalIdentityBindingRepo } from "./externalIdentityBindingRepo.js";
import { schema } from "../schema/pg.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import type { Database } from "../types.js";

/**
 * External identity bindings and their two-step privileged rebind requests
 * (ADR-031 D5.1, #645, migration 0056) in the REAL PostgreSQL store.
 *
 * INVARIANT (two partial UNIQUE indexes, D5.1): while active, one external
 * identity maps to at most ONE candidate, and one candidate holds at most one
 * external identity PER ISSUER. The repository never translates these
 * conflicts — the named constraint surfaces raw so the route maps each
 * deterministic conflict shape (subject already bound vs. candidate already
 * bound). Revoking a binding frees both sides immediately.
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
let staffId: string;
let ctx: RequestContext;

const repo = () => createExternalIdentityBindingRepo(db);

async function createIssuer(issuerKey: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.externalIssuers).values({
    id,
    organizationId: orgId,
    issuerKey,
    displayName: `Identity issuer ${issuerKey}`,
    algorithm: "RS256",
    publicKey: `-----BEGIN PUBLIC KEY-----\n${issuerKey}\n-----END PUBLIC KEY-----`,
    keyFingerprint: randomUUID().replace(/-/g, "").repeat(2),
    status: "enabled",
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function createProfile(
  source: "roster" | "provisional",
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.candidateProfiles).values({
    id,
    organizationId: orgId,
    userId: null,
    fields: {},
    source: source as never,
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
  staffId = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Identity Binding Org",
    displayName: "Identity Binding Org",
    slug: `ib-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.users).values({
    id: staffId,
    organizationId: orgId,
    username: `ib-${staffId.slice(0, 8)}`,
    passwordHash: "x",
    name: "Binding operator",
    role: "Admin",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  ctx = createContext(orgId);
}, 120_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("externalIdentityBindingRepo (0056)", () => {
  it("creates a staff binding and resolves it actively per issuer namespace", async () => {
    const issuerA = await createIssuer("https://bind-a.example.com");
    const issuerB = await createIssuer("https://bind-b.example.com");
    const profileId = await createProfile("roster");

    const binding = await repo().create(ctx, {
      issuerId: issuerA,
      externalSubject: "subject-1",
      candidateProfileId: profileId,
      origin: "staff",
      createdBy: staffId,
    });
    expect(binding.status).toBe("active");
    expect(binding.origin).toBe("staff");

    const resolved = await repo().findActiveByIssuerAndSubject(
      ctx,
      issuerA,
      "subject-1",
    );
    expect(resolved?.id).toBe(binding.id);
    expect(resolved?.candidateProfileId).toBe(profileId);

    // The same subject under a DIFFERENT issuer must not hit this binding —
    // the lookup always carries issuer_id (D5.1).
    expect(
      await repo().findActiveByIssuerAndSubject(ctx, issuerB, "subject-1"),
    ).toBeNull();
  });

  it("releases both uniqueness sides on revoke and allows re-binding", async () => {
    const issuerId = await createIssuer("https://rebind-free.example.com");
    const profileA = await createProfile("roster");
    const profileB = await createProfile("provisional");

    const binding = await repo().create(ctx, {
      issuerId,
      externalSubject: "subject-free",
      candidateProfileId: profileA,
      origin: "staff",
      createdBy: staffId,
    });

    await repo().revokeById(ctx, {
      identityBindingId: binding.id,
      revokedBy: staffId,
      now: new Date(),
    });
    expect(
      await repo().findActiveByIssuerAndSubject(ctx, issuerId, "subject-free"),
    ).toBeNull();

    // Partial UNIQUE (WHERE status='active'): the revoked row no longer binds
    // either the subject or the candidate.
    const rebound = await repo().create(ctx, {
      issuerId,
      externalSubject: "subject-free",
      candidateProfileId: profileB,
      origin: "staff",
      createdBy: staffId,
    });
    expect(rebound.id).not.toBe(binding.id);
  });

  it("rejects a second active binding for the same subject by its named constraint", async () => {
    const issuerId = await createIssuer("https://subject-dup.example.com");
    const profileA = await createProfile("roster");
    const profileB = await createProfile("roster");

    await repo().create(ctx, {
      issuerId,
      externalSubject: "subject-dup",
      candidateProfileId: profileA,
      origin: "staff",
      createdBy: staffId,
    });

    // No translation: the raw unique_violation with its constraint name is
    // the conflict surface the route maps to the identity-conflict shape.
    const rejected = await repo()
      .create(ctx, {
        issuerId,
        externalSubject: "subject-dup",
        candidateProfileId: profileB,
        origin: "staff",
        createdBy: staffId,
      })
      .then(
        () => null,
        (err) => err,
      );
    expect(pgCode(rejected)).toBe("23505");
    expect(pgConstraint(rejected)).toBe(
      "external_identity_bindings_org_issuer_subject_active_unique",
    );
  });

  it("rejects a second active binding for the same candidate by its named constraint", async () => {
    const issuerId = await createIssuer("https://cand-dup.example.com");
    const profileId = await createProfile("roster");

    await repo().create(ctx, {
      issuerId,
      externalSubject: "subject-first",
      candidateProfileId: profileId,
      origin: "staff",
      createdBy: staffId,
    });

    const rejected = await repo()
      .create(ctx, {
        issuerId,
        externalSubject: "subject-second",
        candidateProfileId: profileId,
        origin: "staff",
        createdBy: staffId,
      })
      .then(
        () => null,
        (err) => err,
      );
    expect(pgCode(rejected)).toBe("23505");
    expect(pgConstraint(rejected)).toBe(
      "external_identity_bindings_org_issuer_profile_active_unique",
    );
  });
});

describe("externalIdentityRebindRequestRepo (0056)", () => {
  it("creates a pending rebind request, finds it by binding, and rejects from === to", async () => {
    const issuerId = await createIssuer("https://rebind.example.com");
    const fromProfile = await createProfile("roster");
    const toProfile = await createProfile("roster");
    const binding = await repo().create(ctx, {
      issuerId,
      externalSubject: "subject-rebind",
      candidateProfileId: fromProfile,
      origin: "staff",
      createdBy: staffId,
    });

    const now = new Date();
    const request = await repo().createRebindRequest(ctx, {
      identityBindingId: binding.id,
      fromCandidateProfileId: fromProfile,
      toCandidateProfileId: toProfile,
      requestedBy: staffId,
      requestedAt: now,
    });
    expect(request.status).toBe("pending");

    const pending = await repo().findPendingRebindRequestByBindingId(
      ctx,
      binding.id,
    );
    expect(pending?.id).toBe(request.id);

    // D5.1: a rebind may not be a no-op (from <> to CHECK).
    const rejected = await repo()
      .createRebindRequest(ctx, {
        identityBindingId: binding.id,
        fromCandidateProfileId: fromProfile,
        toCandidateProfileId: fromProfile,
        requestedBy: staffId,
        requestedAt: now,
      })
      .then(
        () => null,
        (err) => err,
      );
    expect(pgCode(rejected)).toBe("23514");
  });

  it("keeps one pending request per binding and names the constraint", async () => {
    const issuerId = await createIssuer("https://rebind-pending.example.com");
    const fromProfile = await createProfile("roster");
    const toProfile = await createProfile("roster");
    const binding = await repo().create(ctx, {
      issuerId,
      externalSubject: "subject-rebind-pending",
      candidateProfileId: fromProfile,
      origin: "staff",
      createdBy: staffId,
    });

    const now = new Date();
    await repo().createRebindRequest(ctx, {
      identityBindingId: binding.id,
      fromCandidateProfileId: fromProfile,
      toCandidateProfileId: toProfile,
      requestedBy: staffId,
      requestedAt: now,
    });

    const rejected = await repo()
      .createRebindRequest(ctx, {
        identityBindingId: binding.id,
        fromCandidateProfileId: fromProfile,
        toCandidateProfileId: toProfile,
        requestedBy: staffId,
        requestedAt: now,
      })
      .then(
        () => null,
        (err) => err,
      );
    expect(pgCode(rejected)).toBe("23505");
    expect(pgConstraint(rejected)).toBe(
      "external_identity_rebind_requests_org_binding_pending_unique",
    );
  });

  it("approves and cancels are CAS on the pending state", async () => {
    const issuerId = await createIssuer("https://rebind-cas.example.com");
    const fromProfileA = await createProfile("roster");
    const fromProfileB = await createProfile("roster");
    const toProfileA = await createProfile("roster");
    const toProfileB = await createProfile("roster");
    const bindingA = await repo().create(ctx, {
      issuerId,
      externalSubject: "subject-cas-a",
      candidateProfileId: fromProfileA,
      origin: "staff",
      createdBy: staffId,
    });
    const bindingB = await repo().create(ctx, {
      issuerId,
      externalSubject: "subject-cas-b",
      candidateProfileId: fromProfileB,
      origin: "staff",
      createdBy: staffId,
    });

    const now = new Date();
    const toApprove = await repo().createRebindRequest(ctx, {
      identityBindingId: bindingA.id,
      fromCandidateProfileId: fromProfileA,
      toCandidateProfileId: toProfileA,
      requestedBy: staffId,
      requestedAt: now,
    });
    const toCancel = await repo().createRebindRequest(ctx, {
      identityBindingId: bindingB.id,
      fromCandidateProfileId: fromProfileB,
      toCandidateProfileId: toProfileB,
      requestedBy: staffId,
      requestedAt: now,
    });

    const approved = await repo().approveRebindRequest(ctx, {
      requestId: toApprove.id,
      approvedBy: staffId,
      now,
    });
    expect(approved?.status).toBe("approved");
    expect(approved?.approvedBy).toBe(staffId);

    // Already approved: the CAS misses and the caller maps null to a conflict.
    expect(
      await repo().approveRebindRequest(ctx, {
        requestId: toApprove.id,
        approvedBy: staffId,
        now,
      }),
    ).toBeNull();

    const cancelled = await repo().cancelRebindRequest(ctx, {
      requestId: toCancel.id,
      now,
    });
    expect(cancelled?.status).toBe("cancelled");
    expect(
      await repo().cancelRebindRequest(ctx, { requestId: toCancel.id, now }),
    ).toBeNull();

    // After the terminal states the pending lookup is empty.
    expect(
      await repo().findPendingRebindRequestByBindingId(ctx, bindingA.id),
    ).toBeNull();
    expect(
      await repo().findPendingRebindRequestByBindingId(ctx, bindingB.id),
    ).toBeNull();
  });
});
