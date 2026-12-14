import jwt from "jsonwebtoken";

/**
 * LaunchGrant asymmetric verification mechanism (ADR-031 D4.1/D4.2, #645).
 *
 * OWNERSHIP: this module owns ONLY the cryptographic/judgment mechanism.
 * Every parameter — the issuer's pinned algorithm, its (and its previous)
 * public key, the overlap-window deadline, the deployment federation
 * audience and the server clock — arrives as an explicit argument; nothing
 * is read from env (the same discipline as `session.ts`). The verification
 * ORDER across steps that need infrastructure (the issuer-row lookup,
 * exam-binding resolution) is orchestrated by the single funnel owner in
 * apps/api/src/lib/federation/launchGrantVerifier.ts; this module never
 * sees a database.
 *
 * PROTOCOL (D4.1 :997-1001): cross-protocol token interjection always
 * fails. Account tokens are HS256 with `authEpoch`; a LaunchGrant requires
 * the asymmetric algorithm pinned by the ISSUER row (never the token's
 * self-declared alg) and typ = exam-launch+jwt. There is no fallback that
 * accepts a second typ or a second algorithm family.
 *
 * The mechanism name deliberately avoids the `verifyLaunchGrant(` anchor —
 * that member-call shape is the SIGNATURE_VERIFICATION_FUNNEL pattern
 * reserved for the orchestrator and its callers (ADR-031 D11.3).
 */

/** Rejection categories — coarse, safe-to-log classes (D4.2 :1033-1034). */
export type LaunchGrantRejectionCategory =
  | "structure"
  | "typ"
  | "algorithm"
  | "signature"
  | "audience"
  | "clock"
  | "claims";

/**
 * Thrown for EVERY mechanism-level rejection. The message is a fixed
 * category string — no token material, no claim values, nothing that could
 * differentiate failures beyond the coarse class the ADR allows in logs.
 */
export class LaunchGrantVerificationError extends Error {
  readonly category: LaunchGrantRejectionCategory;

  constructor(category: LaunchGrantRejectionCategory) {
    super(`launch grant rejected: ${category}`);
    this.name = "LaunchGrantVerificationError";
    this.category = category;
  }
}

const LAUNCH_GRANT_TYP = "exam-launch+jwt";
/** exp − iat ≤ 300 s and exp ≤ now + 300 s (D4.1 :989). */
const MAX_TTL_SECONDS = 300;
/** iat may not be more than 60 s ahead of the server clock (D4.1 :988). */
const MAX_CLOCK_SKEW_SECONDS = 60;

export interface DecodedLaunchGrantHeader {
  alg: string;
  iss: unknown;
}

export interface VerifiedLaunchGrantClaims {
  iss: string;
  sub: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
  exam_key: string;
}

/**
 * Steps 1–2 of the verification order (structure, typ): compact triple with
 * a parsable JSON header carrying the fixed typ. The issuer lookup (step 3)
 * needs the `iss` claim, so decode hands it over unvalidated — the caller
 * resolves the issuer only when `iss` is a string and judges the claim
 * shape through {@link verifyLaunchGrantToken}.
 */
export function decodeLaunchGrantHeader(
  token: string,
): DecodedLaunchGrantHeader {
  if (typeof token !== "string" || token.split(".").length !== 3) {
    throw new LaunchGrantVerificationError("structure");
  }
  const decoded = jwt.decode(token, { complete: true });
  if (
    decoded === null ||
    typeof decoded !== "object" ||
    typeof decoded.header !== "object" ||
    decoded.header === null ||
    typeof decoded.payload !== "object" ||
    decoded.payload === null
  ) {
    throw new LaunchGrantVerificationError("structure");
  }
  const typ = (decoded.header as unknown as Record<string, unknown>).typ;
  if (typ !== LAUNCH_GRANT_TYP) {
    throw new LaunchGrantVerificationError("typ");
  }
  return {
    alg: String(
      (decoded.header as unknown as Record<string, unknown>).alg ?? "",
    ),
    iss: (decoded.payload as Record<string, unknown>).iss,
  };
}

/**
 * Steps 4–8 (alg pinned to the ISSUER's algorithm, signature with the
 * pinned key — one fallback to the previous key inside the overlap window —
 * aud equality, server-clock triple, required claim shapes). The clock is
 * ONLY the `now` argument: jsonwebtoken's own expiry check is disabled
 * (`ignoreExpiration`) so the ADR's exact tolerances are judged once, here.
 *
 * The verified result projects EXACTLY the frozen D4.1 claim set. Any
 * additional claim on the token — authorization claims like
 * role/enroll/eligibility/admission (which MUST be ignored, D4.1 :994-996)
 * or display claims like name/seat/room (which must never reach storage,
 * audit or logs) — is dropped by this projection and can never gain
 * authority downstream.
 */
export function verifyLaunchGrantToken(input: {
  token: string;
  algorithm: "RS256" | "ES256";
  publicKey: string;
  previousPublicKey?: string | null;
  previousKeyExpiresAt?: Date | null;
  audience: string;
  now: Date;
}): { claims: VerifiedLaunchGrantClaims } {
  // Steps 1–2 again: the orchestrator already ran decode, but the mechanism
  // stays safe to call standalone.
  decodeLaunchGrantHeader(input.token);
  const decoded = jwt.decode(input.token, { complete: true });
  if (decoded === null || typeof decoded !== "object") {
    throw new LaunchGrantVerificationError("structure");
  }
  const header = decoded.header as unknown as Record<string, unknown>;
  const payload = decoded.payload as Record<string, unknown>;

  // Step 4: the issuer row's algorithm pins the accepted alg — the token's
  // self-declaration can never select the key. `none` and any other family
  // fail here.
  if (header.alg !== input.algorithm) {
    throw new LaunchGrantVerificationError("algorithm");
  }

  // Step 5: signature under the pinned key; inside the rotation overlap
  // window one fallback verify against the previous key is allowed.
  const verifyOptions: jwt.VerifyOptions = {
    algorithms: [input.algorithm],
    ignoreExpiration: true,
  };
  const previousKey =
    typeof input.previousPublicKey === "string" &&
    input.previousPublicKey.length > 0
      ? input.previousPublicKey
      : null;
  const overlapOpen =
    previousKey !== null &&
    input.previousKeyExpiresAt instanceof Date &&
    !Number.isNaN(input.previousKeyExpiresAt.getTime()) &&
    input.now.getTime() <= input.previousKeyExpiresAt.getTime();
  try {
    jwt.verify(input.token, input.publicKey, verifyOptions);
  } catch {
    if (!overlapOpen || previousKey === null) {
      throw new LaunchGrantVerificationError("signature");
    }
    try {
      jwt.verify(input.token, previousKey, verifyOptions);
    } catch {
      throw new LaunchGrantVerificationError("signature");
    }
  }

  // Step 6: aud exact equality.
  if (payload.aud !== input.audience) {
    throw new LaunchGrantVerificationError("audience");
  }

  // Step 7: the server-clock triple. Missing/non-numeric iat or exp is a
  // claims-shape failure (step 8 vocabulary) because the triple cannot be
  // evaluated without them.
  const iat = payload.iat;
  const exp = payload.exp;
  if (typeof iat !== "number" || !Number.isFinite(iat)) {
    throw new LaunchGrantVerificationError("claims");
  }
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    throw new LaunchGrantVerificationError("claims");
  }
  const nowSec = Math.floor(input.now.getTime() / 1000);
  if (exp <= nowSec) {
    throw new LaunchGrantVerificationError("clock");
  }
  if (iat > nowSec + MAX_CLOCK_SKEW_SECONDS) {
    throw new LaunchGrantVerificationError("clock");
  }
  if (exp > nowSec + MAX_TTL_SECONDS) {
    throw new LaunchGrantVerificationError("clock");
  }
  if (exp - iat > MAX_TTL_SECONDS) {
    throw new LaunchGrantVerificationError("clock");
  }

  // Step 8: required claim shapes (D4.1 table).
  const sub = payload.sub;
  const jti = payload.jti;
  const examKey = payload.exam_key;
  if (typeof sub !== "string" || sub.length < 1 || sub.length > 255) {
    throw new LaunchGrantVerificationError("claims");
  }
  if (typeof jti !== "string" || jti.length < 16 || jti.length > 128) {
    throw new LaunchGrantVerificationError("claims");
  }
  if (
    typeof examKey !== "string" ||
    examKey.length < 1 ||
    examKey.length > 200
  ) {
    throw new LaunchGrantVerificationError("claims");
  }
  if (typeof payload.iss !== "string" || payload.iss.length === 0) {
    throw new LaunchGrantVerificationError("claims");
  }
  if (typeof payload.aud !== "string" || payload.aud.length === 0) {
    throw new LaunchGrantVerificationError("claims");
  }

  const claims: VerifiedLaunchGrantClaims = {
    iss: payload.iss,
    sub,
    aud: payload.aud,
    iat,
    exp,
    jti,
    exam_key: examKey,
  };
  return { claims };
}
