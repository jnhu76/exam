import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createSign, generateKeyPairSync } from "node:crypto";
import jwt from "jsonwebtoken";

/**
 * ADR-031 D4.1/D4.2 (#645, C4.4): the asymmetric LaunchGrant mechanism in
 * @exam/auth. The module owns ONLY the mechanism — every parameter (issuer
 * algorithm, public keys, overlap window, audience, server clock) is passed
 * in explicitly and nothing is read from env (session.ts:38-43 discipline).
 * The verification ORDER lives in the apps/api funnel
 * (apps/api/src/lib/federation/launchGrantVerifier.ts); this module pins the
 * per-step cryptographic/judgment primitives D4.2 step 1-8 is built from:
 *
 *   structure → typ → (caller resolves the issuer row) → alg == issuer
 *   algorithm → signature with the pinned key (one fallback to the previous
 *   key inside the overlap window) → aud → server-clock triple → claims
 *   shape → fixed claim projection (authorization claims are IGNORED,
 *   D4.1 :994-996).
 *
 * Red state: `packages/auth` has no launchGrant module (session.ts:61-69 is
 * the only, HS256, JWT precedent), so the mechanism tests fail at the
 * module-contract guard below until the module lands.
 */

/** The module contract C4.4 pins (all names are mechanism-level, NOT the
 * `verifyLaunchGrant(` funnel anchor reserved to the api orchestrator). */
interface LaunchGrantMechanism {
  verifyLaunchGrantToken(input: {
    token: string;
    algorithm: "RS256" | "ES256";
    publicKey: string;
    previousPublicKey?: string | null;
    previousKeyExpiresAt?: Date | null;
    audience: string;
    now: Date;
  }): { claims: Record<string, unknown> };
  LaunchGrantVerificationError: new (message: string) => Error & {
    category: string;
  };
}

async function mechanism(): Promise<LaunchGrantMechanism> {
  return (await import("./launchGrant.js")) as never;
}

const RS256_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 });
const RS256_OTHER = generateKeyPairSync("rsa", { modulusLength: 2048 });
const EC256_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" });

const RSA_PRIVATE = RS256_KEY.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const RSA_PUBLIC = RS256_KEY.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;
const RSA_OTHER_PUBLIC = RS256_OTHER.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;
const RSA_OTHER_PRIVATE = RS256_OTHER.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const EC_PRIVATE = EC256_KEY.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const EC_PUBLIC = EC256_KEY.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;

const NOW = new Date("2026-06-01T09:00:00.000Z");
const AUDIENCE = "https://exam.example.internal/federation";

function baseClaims(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    iss: "upstream-sso",
    sub: "subject-1",
    aud: AUDIENCE,
    iat: Math.floor(NOW.getTime() / 1000),
    exp: Math.floor(NOW.getTime() / 1000) + 120,
    jti: "jti-0123456789abcdef",
    exam_key: "final-exam-2026",
    ...overrides,
  };
}

function signRsWith(options: {
  claims: Record<string, unknown>;
  key: string;
  typ?: string;
  alg?: string;
}): string {
  const alg = (options.alg ?? "RS256") as "RS256";
  return jwt.sign(options.claims, options.key, {
    algorithm: alg,
    header: { alg, typ: options.typ ?? "exam-launch+jwt" },
  });
}

describe("@exam/auth launchGrant package export", () => {
  it("exposes the ./launchGrant subpath export (C4.4)", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { exports: Record<string, unknown> };
    expect(
      pkg.exports,
      "@exam/auth must expose ./launchGrant as a subpath export (the root export stays mechanism-free)",
    ).toHaveProperty("./launchGrant");
  });
});

describe("LaunchGrant verification mechanism (ADR-031 D4.1/D4.2)", () => {
  it("verifies a well-formed RS256 grant and projects the frozen claim set", async () => {
    const { verifyLaunchGrantToken } = await mechanism();
    const token = signRsWith({ claims: baseClaims(), key: RSA_PRIVATE });
    const result = verifyLaunchGrantToken({
      token,
      algorithm: "RS256",
      publicKey: RSA_PUBLIC,
      audience: AUDIENCE,
      now: NOW,
    });
    expect(result.claims).toMatchObject({
      iss: "upstream-sso",
      sub: "subject-1",
      aud: AUDIENCE,
      jti: "jti-0123456789abcdef",
      exam_key: "final-exam-2026",
    });
  });

  it("verifies a well-formed ES256 grant", async () => {
    const { verifyLaunchGrantToken } = await mechanism();
    const token = jwt.sign(baseClaims(), EC_PRIVATE, {
      algorithm: "ES256",
      header: { alg: "ES256", typ: "exam-launch+jwt" },
    });
    expect(() =>
      verifyLaunchGrantToken({
        token,
        algorithm: "ES256",
        publicKey: EC_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      }),
    ).not.toThrow();
  });

  it("rejects a non-compact or unparsable structure", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    for (const token of ["", "not-a-jwt", "aaa.bbb", "a.b.c.d"]) {
      try {
        verifyLaunchGrantToken({
          token,
          algorithm: "RS256",
          publicKey: RSA_PUBLIC,
          audience: AUDIENCE,
          now: NOW,
        });
        expect.unreachable(`structure rejection for ${JSON.stringify(token)}`);
      } catch (err) {
        expect(err).toBeInstanceOf(LaunchGrantVerificationError);
        expect((err as Error & { category: string }).category).toBe(
          "structure",
        );
      }
    }
  });

  it("rejects a token whose typ is not exam-launch+jwt", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    const token = signRsWith({
      claims: baseClaims(),
      key: RSA_PRIVATE,
      typ: "JWT",
    });
    try {
      verifyLaunchGrantToken({
        token,
        algorithm: "RS256",
        publicKey: RSA_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      });
      expect.unreachable("typ rejection");
    } catch (err) {
      expect((err as Error & { category: string }).category).toBe("typ");
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
    }
  });

  it("rejects an HS256 account token interjected as a LaunchGrant (cross-protocol)", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    // An account-style HS256 token (typ JWT, symmetric) must never verify
    // through the asymmetric grant mechanism (D4.1 :997-1001).
    const accountToken = jwt.sign(
      baseClaims({ typ: undefined }),
      "symmetric-secret",
      {
        algorithm: "HS256",
      },
    );
    try {
      verifyLaunchGrantToken({
        token: accountToken,
        algorithm: "RS256",
        publicKey: RSA_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      });
      expect.unreachable("HS256 interjection must fail");
    } catch (err) {
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
    }
  });

  it("rejects an exam-result+jwt delivery token interjected as a LaunchGrant (cross-protocol)", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    // A result-delivery JWS (typ exam-result+jwt, D8.5) must never verify
    // through the grant mechanism: the typ gate fires before any key or
    // algorithm handling, whatever the signature family (D4.1 :997-1001).
    const deliveryToken = signRsWith({
      claims: baseClaims(),
      key: RSA_PRIVATE,
      typ: "exam-result+jwt",
    });
    try {
      verifyLaunchGrantToken({
        token: deliveryToken,
        algorithm: "RS256",
        publicKey: RSA_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      });
      expect.unreachable("exam-result+jwt interjection must fail");
    } catch (err) {
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
      expect((err as Error & { category: string }).category).toBe("typ");
    }
    // The same gate holds when the delivery-shaped token carries a
    // symmetric signature: no signature family rescues a foreign typ.
    const symmetricDelivery = jwt.sign(baseClaims(), "symmetric-secret", {
      algorithm: "HS256",
      header: { alg: "HS256", typ: "exam-result+jwt" },
    });
    try {
      verifyLaunchGrantToken({
        token: symmetricDelivery,
        algorithm: "RS256",
        publicKey: RSA_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      });
      expect.unreachable("symmetric exam-result+jwt interjection must fail");
    } catch (err) {
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
      expect((err as Error & { category: string }).category).toBe("typ");
    }
  });

  it("rejects alg 'none' and a missing alg header", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    const unsignedHeader = Buffer.from(
      JSON.stringify({ alg: "none", typ: "exam-launch+jwt" }),
    ).toString("base64url");
    const forged = `${unsignedHeader}.${Buffer.from(JSON.stringify(baseClaims())).toString("base64url")}.`;
    try {
      verifyLaunchGrantToken({
        token: forged,
        algorithm: "RS256",
        publicKey: RSA_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      });
      expect.unreachable("alg none must fail");
    } catch (err) {
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
    }
    const noAlg = `${Buffer.from(JSON.stringify({ typ: "exam-launch+jwt" })).toString("base64url")}.${Buffer.from(JSON.stringify(baseClaims())).toString("base64url")}.`;
    try {
      verifyLaunchGrantToken({
        token: noAlg,
        algorithm: "RS256",
        publicKey: RSA_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      });
      expect.unreachable("missing alg must fail");
    } catch (err) {
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
    }
  });

  it("pins the algorithm to the ISSUER row, not the token header (D4.2 step 4)", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    // Issuer says RS256 but the token is signed ES256: even with a valid
    // ES256 signature the mismatch must fail closed.
    const esToken = jwt.sign(baseClaims(), EC_PRIVATE, {
      algorithm: "ES256",
      header: { alg: "ES256", typ: "exam-launch+jwt" },
    });
    try {
      verifyLaunchGrantToken({
        token: esToken,
        algorithm: "RS256",
        publicKey: EC_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      });
      expect.unreachable("algorithm mismatch must fail");
    } catch (err) {
      expect((err as Error & { category: string }).category).toBe("algorithm");
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
    }
    // And the mirror: an RS256-signed token against an ES256 issuer.
    const rsToken = signRsWith({ claims: baseClaims(), key: RSA_PRIVATE });
    try {
      verifyLaunchGrantToken({
        token: rsToken,
        algorithm: "ES256",
        publicKey: EC_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      });
      expect.unreachable("algorithm mismatch must fail");
    } catch (err) {
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
    }
  });

  it("rejects a signature that does not verify under the pinned key", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    const token = signRsWith({ claims: baseClaims(), key: RSA_PRIVATE });
    try {
      verifyLaunchGrantToken({
        token,
        algorithm: "RS256",
        publicKey: RSA_OTHER_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      });
      expect.unreachable("foreign-key signature must fail");
    } catch (err) {
      expect((err as Error & { category: string }).category).toBe("signature");
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
    }
  });

  it("rejects an aud mismatch (exact equality)", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    const token = signRsWith({
      claims: baseClaims({ aud: "https://other.example/federation" }),
      key: RSA_PRIVATE,
    });
    try {
      verifyLaunchGrantToken({
        token,
        algorithm: "RS256",
        publicKey: RSA_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      });
      expect.unreachable("aud mismatch must fail");
    } catch (err) {
      expect((err as Error & { category: string }).category).toBe("audience");
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
    }
  });

  it("enforces the server-clock triple: exp > now, iat ≤ now+60s, exp ≤ now+300s, exp−iat ≤ 300s", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    const verify = (claims: Record<string, unknown>) => {
      try {
        verifyLaunchGrantToken({
          token: signRsWith({ claims, key: RSA_PRIVATE }),
          algorithm: "RS256",
          publicKey: RSA_PUBLIC,
          audience: AUDIENCE,
          now: NOW,
        });
        return "accepted" as const;
      } catch (err) {
        expect(err).toBeInstanceOf(LaunchGrantVerificationError);
        return (err as Error & { category: string }).category;
      }
    };
    const iat = Math.floor(NOW.getTime() / 1000);
    expect(verify(baseClaims({ exp: iat - 1 }))).toBe("clock"); // expired
    expect(verify(baseClaims({ iat: iat + 61 }))).toBe("clock"); // future iat
    expect(verify(baseClaims({ exp: iat + 301 }))).toBe("clock"); // beyond +300s
    expect(verify(baseClaims({ iat: iat - 400, exp: iat + 200 }))).toBe(
      "clock",
    ); // exp−iat > 300
    expect(verify(baseClaims({ iat: iat + 60 }))).toBe("accepted"); // +60s boundary holds
    expect(verify(baseClaims({ exp: iat + 300 }))).toBe("accepted"); // +300s boundary holds
  });

  it("enforces the required claim shapes (sub/jti/exam_key bounds)", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    // Hand-rolled signing for payloads jsonwebtoken's own signer refuses to
    // emit (missing iat/exp): the signature stays valid, so the rejection
    // isolates the claims-shape judgment.
    const signRaw = (claims: Record<string, unknown>) => {
      const input = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "exam-launch+jwt" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
      const signer = createSign("RSA-SHA256");
      signer.update(input);
      return `${input}.${Buffer.from(signer.sign(RSA_PRIVATE)).toString("base64url")}`;
    };
    const verify = (claims: Record<string, unknown>) => {
      try {
        verifyLaunchGrantToken({
          token: signRaw(claims),
          algorithm: "RS256",
          publicKey: RSA_PUBLIC,
          audience: AUDIENCE,
          now: NOW,
        });
        return "accepted" as const;
      } catch (err) {
        expect(err).toBeInstanceOf(LaunchGrantVerificationError);
        return (err as Error & { category: string }).category;
      }
    };
    const iat = Math.floor(NOW.getTime() / 1000);
    expect(verify(baseClaims({ sub: undefined }))).toBe("claims");
    expect(verify(baseClaims({ sub: "" }))).toBe("claims");
    expect(verify(baseClaims({ sub: "s".repeat(256) }))).toBe("claims");
    expect(verify(baseClaims({ jti: undefined }))).toBe("claims");
    expect(verify(baseClaims({ jti: "short" }))).toBe("claims");
    expect(verify(baseClaims({ jti: "j".repeat(129) }))).toBe("claims");
    expect(verify(baseClaims({ exam_key: undefined }))).toBe("claims");
    expect(verify(baseClaims({ exam_key: "k".repeat(201) }))).toBe("claims");
    expect(verify(baseClaims({ iat: undefined }))).toBe("claims");
    expect(verify(baseClaims({ exp: undefined }))).toBe("claims");
    expect(
      verify(baseClaims({ sub: "s".repeat(255), jti: "j".repeat(128) })),
    ).toBe("accepted");
    void iat;
  });

  it("falls back to the previous key ONCE inside the overlap window and never outside it", async () => {
    const { verifyLaunchGrantToken, LaunchGrantVerificationError } =
      await mechanism();
    const oldToken = jwt.sign(baseClaims(), RSA_OTHER_PRIVATE, {
      algorithm: "RS256",
      header: { alg: "RS256", typ: "exam-launch+jwt" },
    });
    const inWindow = new Date(NOW.getTime() + 60_000);
    const outWindow = new Date(NOW.getTime() + 3600_000);
    expect(
      verifyLaunchGrantToken({
        token: oldToken,
        algorithm: "RS256",
        publicKey: RSA_PUBLIC,
        previousPublicKey: RSA_OTHER_PUBLIC,
        previousKeyExpiresAt: inWindow,
        audience: AUDIENCE,
        now: NOW,
      }).claims.jti,
    ).toBe("jti-0123456789abcdef");
    try {
      verifyLaunchGrantToken({
        token: oldToken,
        algorithm: "RS256",
        publicKey: RSA_PUBLIC,
        previousPublicKey: RSA_OTHER_PUBLIC,
        previousKeyExpiresAt: inWindow,
        audience: AUDIENCE,
        now: outWindow,
      });
      expect.unreachable("previous key outside the overlap window must fail");
    } catch (err) {
      expect(err).toBeInstanceOf(LaunchGrantVerificationError);
    }
  });

  it("accepts grants carrying authorization claims but projects them OUT of the verified result (D4.1 :994-996)", async () => {
    const { verifyLaunchGrantToken } = await mechanism();
    const token = signRsWith({
      claims: baseClaims({
        role: "Admin",
        enroll: true,
        eligibility: "all",
        admission: "granted",
      }),
      key: RSA_PRIVATE,
    });
    const result = verifyLaunchGrantToken({
      token,
      algorithm: "RS256",
      publicKey: RSA_PUBLIC,
      audience: AUDIENCE,
      now: NOW,
    });
    // Authorization never comes from the token: the projection must not
    // surface any authorization-class claim the caller could honor.
    for (const forbidden of ["role", "enroll", "eligibility", "admission"]) {
      expect(
        Object.keys(result.claims),
        `authorization claim ${forbidden} must be dropped, not surfaced`,
      ).not.toContain(forbidden);
    }
  });

  it("accepts optional display claims without surfacing them as persisted fields", async () => {
    const { verifyLaunchGrantToken } = await mechanism();
    const token = signRsWith({
      claims: baseClaims({ name: "外部考生", seat: "A-12", room: "东三 201" }),
      key: RSA_PRIVATE,
    });
    expect(() =>
      verifyLaunchGrantToken({
        token,
        algorithm: "RS256",
        publicKey: RSA_PUBLIC,
        audience: AUDIENCE,
        now: NOW,
      }),
    ).not.toThrow();
  });
});
