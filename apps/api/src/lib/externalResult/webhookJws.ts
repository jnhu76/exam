import { signExamResultToken } from "@exam/auth/externalResultSignature";
import type { ExternalResultProjection } from "@exam/contracts";

/**
 * The delivery-JWS assembly point — THE funnel anchor for outbound external
 * result tokens (ADR-031 D8.5, D11.3 SIGNATURE_VERIFICATION_FUNNEL
 * `signExternalResult(` half, #645 PR-5).
 *
 * OWNERSHIP: this function assembles; it decides nothing cryptographic. Every
 * claim value is sourced here and delegated to the @exam/auth mechanism
 * (`signExamResultToken`), which owns the pinned-algorithm signing and the
 * closed error categories:
 *   - `kid`/`iss`/`alg`/key — the deployment's result-signing configuration
 *     (D3.1 leaves, fail-closed when the capability is appended);
 *   - `aud` — exactly one target, the row issuer's `issuer_key` (D8.5
 *     :1681-1682: issuer A must not be able to present Exam's delivery to B);
 *   - `jti` — the outbox row id (= the delivery id, D8.4);
 *   - `iat` — the row's created_at, the ENQUEUE instant, never the send
 *     instant (D8.5 :1683) — so retries and requeues re-emit the SAME claims
 *     (claims equality is the contract; ES256 bytes are randomized and are
 *     NOT compared by receivers);
 *   - payload — the row's frozen nine-field projection snapshot, exactly
 *     (D8.2). No `exp`: a result is an event, not a credential (D8.5 :1686).
 *
 * The `signExternalResult(` member-call shape is the funnel pattern: callers
 * live only in the external-result delivery loop (owner implementation
 * enumerates them in config/architecture-policy.mjs, D11.3).
 */

/** The deployment result-signing configuration (D3.1 leaves, projected). */
export interface ExternalResultSigningConfig {
  alg: "RS256" | "ES256";
  privateKey: string;
  kid: string;
  /** The deployment federation audience — the JWS `iss`. */
  iss: string;
}

/** The claimed outbox row facts a delivery JWS is assembled from (D8.4). */
export interface ExternalResultDeliveryRow {
  /** The delivery id — the row id and the JWS `jti`. */
  id: string;
  /** The row's enqueue instant — the JWS `iat` in whole seconds. */
  createdAt: Date;
  /** The frozen canonical projection snapshot (D8.2). */
  payload: ExternalResultProjection;
}

/**
 * Assembles and signs the D8.5 delivery JWS for one claimed outbox row.
 * Returns the compact serialization; throws the mechanism's categorized
 * {@link ExternalResultSignatureError} on a configuration/key rejection
 * (fixed categories, no claim content in the message — D12 red line).
 */
export function signExternalResult(input: {
  row: ExternalResultDeliveryRow;
  /** The row issuer's issuer_key — the single `aud`. */
  issuerKey: string;
  signing: ExternalResultSigningConfig;
}): string {
  return signExamResultToken({
    alg: input.signing.alg,
    privateKey: input.signing.privateKey,
    kid: input.signing.kid,
    iss: input.signing.iss,
    aud: input.issuerKey,
    jti: input.row.id,
    iat: Math.floor(input.row.createdAt.getTime() / 1000),
    projection: input.row.payload,
  });
}
