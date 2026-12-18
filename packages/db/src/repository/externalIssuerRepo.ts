import { and, eq, inArray } from "drizzle-orm";
import { externalIssuers } from "../schema/pg.js";
import type { Database, TenantContext } from "../types.js";
import type { RequestContext } from "@exam/domain";
import { resolveOrganizationId } from "./baseRepo.js";

type IssuerSelect = typeof externalIssuers.$inferSelect;

/** Plain external-issuer row (framework-free). */
export interface ExternalIssuerRow {
  id: string;
  organizationId: string;
  issuerKey: string;
  displayName: string;
  algorithm: "RS256" | "ES256";
  publicKey: string;
  keyFingerprint: string;
  previousPublicKey: string | null;
  previousKeyExpiresAt: Date | null;
  status: "enabled" | "disabled";
  disabledAt: Date | null;
  disabledBy: string | null;
  disabledKeyFingerprint: string | null;
  allowJit: boolean;
  resultApiKeyDigest: string | null;
  webhookEndpointUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function toRow(row: IssuerSelect): ExternalIssuerRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    issuerKey: row.issuerKey,
    displayName: row.displayName,
    algorithm: row.algorithm,
    publicKey: row.publicKey,
    keyFingerprint: row.keyFingerprint,
    previousPublicKey: row.previousPublicKey,
    previousKeyExpiresAt: row.previousKeyExpiresAt,
    status: row.status,
    disabledAt: row.disabledAt,
    disabledBy: row.disabledBy,
    disabledKeyFingerprint: row.disabledKeyFingerprint,
    allowJit: row.allowJit,
    resultApiKeyDigest: row.resultApiKeyDigest,
    webhookEndpointUrl: row.webhookEndpointUrl,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * External issuer persistence (ADR-031 D3.1/D3.4, #645).
 *
 * PROTOCOL (D3.1): `issuer_key` (= the token `iss`) is UNIQUE across the
 * whole deployment and deliberately NOT composite with the organization —
 * the public launch endpoint must resolve the issuer row before any
 * organization anchor exists, so one iss can never have two readings. Only
 * public key material is stored; private keys never enter this table. The
 * deployment-wide / partial-unique conflicts of `create` surface as raw
 * 23505s with their constraint names — no translation (D7 names exactly one
 * translated conflict: the launch-grant replay).
 */
export function createExternalIssuerRepo(db: Database) {
  const orgId = (ctx: TenantContext | RequestContext) =>
    resolveOrganizationId(ctx);

  return {
    /**
     * Creates the issuer in the `enabled` state (D3.1). Rotation state
     * (`previous_*`) and disablement are operator commands layered on this
     * row; `resultApiKeyDigest` is written at create or through the C5.8
     * pull-key rotation and consumed only by the Pull auth boundary (C5.9).
     */
    async create(
      ctx: TenantContext | RequestContext,
      input: {
        issuerKey: string;
        displayName: string;
        algorithm: "RS256" | "ES256";
        publicKey: string;
        keyFingerprint: string;
        webhookEndpointUrl?: string;
        resultApiKeyDigest?: string | null;
      },
    ): Promise<ExternalIssuerRow> {
      const inserted = await db
        .insert(externalIssuers)
        .values({
          id: crypto.randomUUID(),
          organizationId: orgId(ctx),
          issuerKey: input.issuerKey,
          displayName: input.displayName,
          algorithm: input.algorithm,
          publicKey: input.publicKey,
          keyFingerprint: input.keyFingerprint,
          webhookEndpointUrl: input.webhookEndpointUrl ?? null,
          status: "enabled",
          allowJit: false,
          resultApiKeyDigest: input.resultApiKeyDigest ?? null,
        })
        .returning();
      return toRow(inserted[0]!);
    },

    /**
     * Operator rename / webhook reconfiguration (D3.2 :883) and the
     * Pull-key digest swap (D8.6, #645 C5.8). Field-scoped: the trust root
     * is NOT writable here (rotation is its own command, C4.6); the digest
     * swap replaces the stored SHA-256 value, which is what immediately
     * invalidates the previous Pull key — plaintext never passes through
     * this write face. Null when no row matches this organization.
     */
    async updateProfile(
      ctx: TenantContext | RequestContext,
      input: {
        issuerId: string;
        displayName?: string;
        webhookEndpointUrl?: string;
        resultApiKeyDigest?: string;
        now: Date;
      },
    ): Promise<ExternalIssuerRow | null> {
      const updates: {
        displayName?: string;
        webhookEndpointUrl?: string;
        resultApiKeyDigest?: string;
        updatedAt: Date;
      } = { updatedAt: input.now };
      if (input.displayName !== undefined) {
        updates.displayName = input.displayName;
      }
      if (input.webhookEndpointUrl !== undefined) {
        updates.webhookEndpointUrl = input.webhookEndpointUrl;
      }
      if (input.resultApiKeyDigest !== undefined) {
        updates.resultApiKeyDigest = input.resultApiKeyDigest;
      }
      const updated = await db
        .update(externalIssuers)
        .set(updates)
        .where(
          and(
            eq(externalIssuers.organizationId, orgId(ctx)),
            eq(externalIssuers.id, input.issuerId),
          ),
        )
        .returning();
      return updated[0] ? toRow(updated[0]) : null;
    },

    /**
     * Grant/revoke the issuer-level JIT authorization (D3.2 :887). Null
     * when no row matches this organization.
     */
    async setAllowJit(
      ctx: TenantContext | RequestContext,
      input: { issuerId: string; allowJit: boolean; now: Date },
    ): Promise<{ row: ExternalIssuerRow; previousAllowJit: boolean } | null> {
      const before = await db
        .select({ allowJit: externalIssuers.allowJit })
        .from(externalIssuers)
        .where(
          and(
            eq(externalIssuers.organizationId, orgId(ctx)),
            eq(externalIssuers.id, input.issuerId),
          ),
        )
        .limit(1);
      const previousAllowJit = before[0]?.allowJit;
      if (previousAllowJit === undefined) return null;
      const updated = await db
        .update(externalIssuers)
        .set({ allowJit: input.allowJit, updatedAt: input.now })
        .where(
          and(
            eq(externalIssuers.organizationId, orgId(ctx)),
            eq(externalIssuers.id, input.issuerId),
          ),
        )
        .returning();
      return updated[0] ? { row: toRow(updated[0]), previousAllowJit } : null;
    },

    /**
     * The D3.3 kill switch's write face (write inside the disable command's
     * transaction, under the issuer row lock the command already holds).
     * CAS on `status='enabled'`: a second disable is a zero-row update →
     * null, the disabled fields are written exactly once, and
     * `disabled_key_fingerprint` freezes the trust root the revocation
     * covers. The callers' batch session revocation rides the SAME
     * transaction (D3.3 :930-933).
     */
    async disable(
      ctx: TenantContext | RequestContext,
      input: {
        issuerId: string;
        disabledBy: string;
        disabledKeyFingerprint: string;
        now: Date;
      },
    ): Promise<ExternalIssuerRow | null> {
      const updated = await db
        .update(externalIssuers)
        .set({
          status: "disabled",
          disabledAt: input.now,
          disabledBy: input.disabledBy,
          disabledKeyFingerprint: input.disabledKeyFingerprint,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(externalIssuers.organizationId, orgId(ctx)),
            eq(externalIssuers.id, input.issuerId),
            eq(externalIssuers.status, "enabled"),
          ),
        )
        .returning();
      return updated[0] ? toRow(updated[0]) : null;
    },

    /**
     * Re-enable (D3.4 :959-963). The rotation/confirmation gates are the
     * COMMAND's judgment on the locked row; this CAS only refuses to flip a
     * row that is not disabled. `disabled_key_fingerprint` is kept — it is
     * the permanent record of which key lost trust.
     */
    async enable(
      ctx: TenantContext | RequestContext,
      input: { issuerId: string; now: Date },
    ): Promise<ExternalIssuerRow | null> {
      const updated = await db
        .update(externalIssuers)
        .set({ status: "enabled", updatedAt: input.now })
        .where(
          and(
            eq(externalIssuers.organizationId, orgId(ctx)),
            eq(externalIssuers.id, input.issuerId),
            eq(externalIssuers.status, "disabled"),
          ),
        )
        .returning();
      return updated[0] ? toRow(updated[0]) : null;
    },

    /**
     * Key rotation write (D3.4 :944-958). The caller passes the outgoing
     * trust root: an explicit overlap window parks it in `previous_*`, a
     * default rotation passes null — which also TERMINATES any open window
     * (early termination is the same command, D3.4 :955-956), so at most one
     * old key ever exists. The algorithm is written only through the same
     * gate the command judged (refused while a window is open).
     */
    async rotateKey(
      ctx: TenantContext | RequestContext,
      input: {
        issuerId: string;
        algorithm: "RS256" | "ES256";
        publicKey: string;
        keyFingerprint: string;
        previousPublicKey: string | null;
        previousKeyExpiresAt: Date | null;
        now: Date;
      },
    ): Promise<ExternalIssuerRow | null> {
      const updated = await db
        .update(externalIssuers)
        .set({
          algorithm: input.algorithm,
          publicKey: input.publicKey,
          keyFingerprint: input.keyFingerprint,
          previousPublicKey: input.previousPublicKey,
          previousKeyExpiresAt: input.previousKeyExpiresAt,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(externalIssuers.organizationId, orgId(ctx)),
            eq(externalIssuers.id, input.issuerId),
          ),
        )
        .returning();
      return updated[0] ? toRow(updated[0]) : null;
    },

    /**
     * Deployment-wide resolution by exact, case-sensitive `iss` (D4.2 step
     * 3). Returns the row regardless of status — the verification sequence
     * judges `enabled`; a disabled issuer resolving here is the D3.3 kill
     * switch's input, not a lookup failure.
     */
    async findByIssuerKey(
      issuerKey: string,
    ): Promise<ExternalIssuerRow | null> {
      const rows = await db
        .select()
        .from(externalIssuers)
        .where(eq(externalIssuers.issuerKey, issuerKey))
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Tenant-scoped row lock — the serialization point of the launch
     * transaction's issuer re-read (D7 step 2) and of the disable command's
     * issuer → sessions ordering (D3.3). Foreign-org ids return null.
     */
    async findByIdForUpdate(
      ctx: TenantContext | RequestContext,
      issuerId: string,
    ): Promise<ExternalIssuerRow | null> {
      const rows = await db
        .select()
        .from(externalIssuers)
        .for("update")
        .where(
          and(
            eq(externalIssuers.organizationId, orgId(ctx)),
            eq(externalIssuers.id, issuerId),
          ),
        );
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Audit-actor hydration read face (D12): issuer actors render as
     * `display_name`. Ids that resolve to nothing are absent from the map —
     * the renderer decides the placeholder; this layer never fabricates a
     * display name for an unknown issuer.
     */
    async listDisplayNamesByIds(
      ctx: TenantContext | RequestContext,
      issuerIds: string[],
    ): Promise<Map<string, string>> {
      if (issuerIds.length === 0) return new Map();
      const rows = await db
        .select({
          id: externalIssuers.id,
          displayName: externalIssuers.displayName,
        })
        .from(externalIssuers)
        .where(
          and(
            eq(externalIssuers.organizationId, orgId(ctx)),
            inArray(externalIssuers.id, issuerIds),
          ),
        );
      return new Map(rows.map((row) => [row.id, row.displayName]));
    },
  };
}

export type ExternalIssuerRepo = ReturnType<typeof createExternalIssuerRepo>;
