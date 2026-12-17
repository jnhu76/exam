import { createPrivateKey, type KeyObject } from "node:crypto";
import jwt from "jsonwebtoken";
import type { ExternalResultProjection } from "@exam/contracts";

/**
 * External-result JWS signing mechanism (ADR-031 D8.5, #645).
 *
 * OWNERSHIP: this module owns ONLY the signing mechanism. Every parameter —
 * the deployment-pinned algorithm, the result-signing private key, its kid,
 * the federation audience, the target issuer key, the delivery id, the
 * enqueue instant and the canonical projection — arrives as an explicit
 * argument; nothing is read from env and the current clock is NEVER
 * consulted: `iat` is the outbox row's created_at passed in by the caller
 * (D8.5 :1683), so retries and requeues re-emit the SAME claims. No `exp`:
 * a result is an event, not a credential (D8.5 :1686). The ordering that
 * needs infrastructure (outbox claim, webhook send) lives in the
 * external-result funnel in apps/api; this module never sees a database.
 *
 * PROTOCOL: the emitted header and claims are exactly the parameters —
 * `typ` is the fixed exam-result+jwt (D8.5 :1680), `kid` rides the header
 * for upstream key selection (D8.5 :1680-1681), `aud` names exactly one
 * target issuer (D8.5 :1681-1682), and the rest of the payload is the
 * canonical nine-field projection (D8.2). The algorithm is pinned by the
 * explicit argument over the RS256|ES256 closed set (D3.1): a symmetric or
 * "none" family never reaches the library — the mirror of D4.2 step 4,
 * where the deployment configuration, not any value, selects the algorithm.
 *
 * The mechanism name deliberately avoids the `signExternalResult(` anchor —
 * that member-call shape is the SIGNATURE_VERIFICATION_FUNNEL pattern
 * reserved for the external-result funnel owner (ADR-031 D11.2 :1867-1870);
 * the same naming discipline as verifyLaunchGrantToken vs verifyLaunchGrant
 * (launchGrant.ts:22-25).
 */

/** Rejection categories — coarse, safe-to-log classes (D12 log red line). */
export type ExamResultSignatureCategory = "alg" | "key";

/**
 * Thrown for EVERY mechanism-level rejection. The message is a fixed
 * category string — no key material, no claim values, no projection
 * content.
 */
export class ExternalResultSignatureError extends Error {
  readonly category: ExamResultSignatureCategory;

  constructor(category: ExamResultSignatureCategory) {
    super(`external result signing rejected: ${category}`);
    this.name = "ExternalResultSignatureError";
    this.category = category;
  }
}

const EXAM_RESULT_TYP = "exam-result+jwt";

/**
 * D3.1 asymmetric closed set: the value is the asymmetric key family able
 * to produce each pinned algorithm; anything outside the two keys fails
 * closed. A key whose family does not match the pinned algorithm is equally
 * unusable — the emitted alg is only ever the explicit parameter, and it
 * must actually be producible.
 */
const SIGNING_ALG = {
  RS256: "rsa",
  ES256: "ec",
} as const;

type SigningAlg = keyof typeof SIGNING_ALG;

export interface ExamResultTokenInput {
  /** Deployment-pinned algorithm; the ONLY source of the emitted alg. */
  alg: SigningAlg;
  /** Deployment result-signing private key (env-injected, never committed). */
  privateKey: string;
  /** Deployment result-signing key id — written into the JWS header. */
  kid: string;
  /** Deployment federation audience. */
  iss: string;
  /** Exactly one target issuer_key. */
  aud: string;
  /** The delivery id — the outbox row id. */
  jti: string;
  /** The outbox row's created_at, in seconds — the caller's enqueue instant. */
  iat: number;
  /** The canonical nine-field projection (D8.2, @exam/contracts). */
  projection: ExternalResultProjection;
}

export function signExamResultToken(input: ExamResultTokenInput): string {
  // The runtime closed set: values outside the TS union (any symmetric or
  // "none" family) resolve to no key family and fail here, never at the
  // library — so the library's own algorithm handling can never widen the
  // set.
  const expectedKeyType: "rsa" | "ec" | undefined =
    input.alg === "RS256"
      ? SIGNING_ALG.RS256
      : input.alg === "ES256"
        ? SIGNING_ALG.ES256
        : undefined;
  if (expectedKeyType === undefined) {
    throw new ExternalResultSignatureError("alg");
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(input.privateKey);
  } catch {
    throw new ExternalResultSignatureError("key");
  }
  if (key.asymmetricKeyType !== expectedKeyType) {
    throw new ExternalResultSignatureError("key");
  }
  // Claims = the envelope + the canonical projection, EXACTLY — nothing
  // added, nothing dropped; iat stays the caller's enqueue instant.
  const claims = {
    iss: input.iss,
    aud: input.aud,
    jti: input.jti,
    iat: input.iat,
    ...input.projection,
  };
  try {
    return jwt.sign(claims, key, {
      algorithm: input.alg,
      header: { alg: input.alg, typ: EXAM_RESULT_TYP, kid: input.kid },
    });
  } catch {
    // Residual signing failures (key material that cannot produce the
    // pinned algorithm) fail closed as the fixed category — a raw library
    // or crypto error never escapes the mechanism.
    throw new ExternalResultSignatureError("key");
  }
}
