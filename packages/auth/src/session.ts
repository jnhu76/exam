import { createHash } from "node:crypto";
import { type AccountRequestContext } from "@exam/domain";
import jwt from "jsonwebtoken";

/**
 * JWT payload containing user identity without runtime-computed fields.
 *
 * `authEpoch` (#325) is the credential-generation claim: the value of
 * `users.auth_epoch` at signing time. Verification rejects any token whose
 * claim is missing, malformed, or negative — there is no legacy fallback —
 * so tokens issued before the revocation contract fail closed.
 */
// The JWT is an account credential and deliberately projects the `user`
// principal's identity fields only: the principal discriminant and the
// candidate-session fields are request-time facts, not token claims.
export interface JwtPayload extends Omit<
  AccountRequestContext,
  "kind" | "permissions" | "sessionId" | "targetOrganizationId"
> {
  /** Credential generation this token was issued under (non-negative integer). */
  authEpoch: number;
}

/**
 * Validates the revocation-critical `authEpoch` claim. Returns true only for
 * a finite non-negative integer (0 included). Every other shape fails closed:
 * legacy tokens lacking the claim are not credentials.
 */
function isValidAuthEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Signs a JWT with the given payload and secret, defaulting to 24h HS256.
 * The payload must carry an explicit valid `authEpoch`; signing never
 * defaults it.
 *
 * INVARIANT (#733 R3): the secret is a required explicit dependency.
 * @exam/auth owns the JWT mechanism only — application mode and secret
 * policy belong to the application config authority (settings →
 * runtimeConfig), which resolves and passes the secret in. The package
 * reads no environment; enforced by scripts/check-architecture.mjs.
 */
export function signJWT(
  payload: JwtPayload,
  secret: string,
  options?: jwt.SignOptions,
): string {
  return jwt.sign(payload, secret, {
    expiresIn: "24h",
    algorithm: "HS256",
    ...options,
  });
}

/**
 * Verifies a JWT and returns the decoded payload. Throws if expired/invalid,
 * or when the `authEpoch` claim is missing/non-number/non-integer/negative —
 * those tokens fail closed instead of being trusted as epoch 0.
 */
export function verifyJWT(token: string, secret: string): JwtPayload {
  const decoded = jwt.verify(token, secret, {
    algorithms: ["HS256"],
  });
  if (!isValidAuthEpoch((decoded as JwtPayload).authEpoch)) {
    throw new jwt.JsonWebTokenError("jwt authEpoch claim missing or invalid");
  }
  return decoded as JwtPayload;
}

/** Derives a deterministic session ID by SHA-256 hashing the JWT token. */
export function deriveSessionId(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
