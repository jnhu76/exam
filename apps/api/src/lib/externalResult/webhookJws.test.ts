import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ExternalResultProjectionSchema } from "@exam/contracts";
import { ExternalResultSignatureError } from "@exam/auth/externalResultSignature";
import type { ExternalResultProjection } from "@exam/contracts";
import type { signExternalResult } from "./webhookJws.js";

/**
 * The outbound delivery JWS assembly point (ADR-031 D8.5, #645 C5.7).
 *
 * OWNERSHIP: `signExternalResult` is THE funnel anchor for delivery-JWS
 * assembly (the SIGNATURE_VERIFICATION_FUNNEL half-reserve, D11.3): it
 * sources every claim from its explicit inputs — `kid`/`iss` from the
 * deployment result-signing config, `aud` from the target issuer row's
 * issuer_key, `jti` from the outbox row id, `iat` from the row's created_at
 * (the enqueue instant, never the send instant, D8.5 :1683) — and delegates
 * the cryptography to the @exam/auth mechanism (signExamResultToken). The
 * payload is the claimed row's FROZEN projection snapshot exactly, so
 * retries and requeues re-emit the SAME claims (D8.5 :1683-1685) — claims
 * equality is the contract, byte equality is not (ES256 randomizes).
 *
 * RED: apps/api/src/lib/externalResult/webhookJws.ts does not exist yet, so
 * every case fails at the per-test dynamic import — the contract-fetch point,
 * the same red shape the committed repo-test precedent uses
 * (packages/db/src/repository/externalResultOutboxRepo.test.ts:14). The
 * type-side import keeps every call type-checked against the same module.
 *
 * The crypto itself is pinned by packages/auth/src/externalResultSignature.test.ts
 * (C5.6); this file pins the ASSEMBLY — where each claim value comes from and
 * that the emitted wire form is a verifiable compact JWS.
 */

interface SignExternalResultModule {
  signExternalResult: typeof signExternalResult;
}

async function funnel(): Promise<SignExternalResultModule> {
  return (await import("./webhookJws.js")) as never;
}

const KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const RSA_PRIVATE = KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const RSA_PUBLIC_PEM = KEY_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;

const ISS = "https://exam.example.internal/federation";
const KID = "exam-result-key-2026-winter";
const AUD = "lab-issuer";
const JTI = "0b3e6c1e-5f7a-4c2d-9a1b-2e4d6f8a0c3e";
/** A historical enqueue instant — months away from any wall-clock stamp. */
const CREATED_AT = new Date("2026-06-01T09:00:00.000Z");

const PROJECTION: ExternalResultProjection =
  ExternalResultProjectionSchema.parse({
    schemaVersion: 1,
    issuer: AUD,
    externalSubject: "subject-2026-0001",
    externalExamKey: "final-exam-2026-spring",
    attemptNo: 1,
    totalScore: 87.5,
    passed: true,
    resultVersion: 1,
    completedAt: "2026-06-01T08:55:30.000Z",
  });

function signingConfig() {
  return {
    alg: "RS256" as const,
    privateKey: RSA_PRIVATE,
    kid: KID,
    iss: ISS,
  };
}

/** Decodes a compact JWS without any library: header, payload, signature. */
function decodeCompactJws(token: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
} {
  const parts = token.split(".");
  expect(
    parts,
    "a delivery JWS is compact-serialized (three segments)",
  ).toHaveLength(3);
  const header = JSON.parse(
    Buffer.from(parts[0]!, "base64url").toString("utf8"),
  );
  const payload = JSON.parse(
    Buffer.from(parts[1]!, "base64url").toString("utf8"),
  );
  return { header, payload };
}

/** Verifies the RS256 signature over the signing input against the public key. */
function verifyRs256(token: string, publicKeyPem: string): void {
  const [header, payload, signature] = token.split(".");
  const signatureBits = Buffer.from(signature!, "base64url");
  const ok = createVerify("RSA-SHA256")
    .update(`${header}.${payload}`)
    .verify(publicKeyPem, signatureBits);
  expect(
    ok,
    "the delivery JWS verifies against the deployment public key",
  ).toBe(true);
}

const CANONICAL_PROJECTION_KEYS = [
  "schemaVersion",
  "issuer",
  "externalSubject",
  "externalExamKey",
  "attemptNo",
  "totalScore",
  "passed",
  "resultVersion",
  "completedAt",
];

describe("D8.5 delivery JWS assembly — signExternalResult (funnel anchor)", () => {
  it("emits the D8.5 header: typ=exam-result+jwt, the deployment kid, the pinned alg", async () => {
    const { signExternalResult } = await funnel();
    const token = signExternalResult({
      row: { id: JTI, createdAt: CREATED_AT, payload: PROJECTION },
      issuerKey: AUD,
      signing: signingConfig(),
    });
    const { header } = decodeCompactJws(token);
    expect(header).toMatchObject({
      typ: "exam-result+jwt",
      kid: KID,
      alg: "RS256",
    });
  });

  it("sources every claim from its input: iss from config, aud = the row issuer's issuer_key, jti = row id, iat = row created_at", async () => {
    const { signExternalResult } = await funnel();
    const token = signExternalResult({
      row: { id: JTI, createdAt: CREATED_AT, payload: PROJECTION },
      issuerKey: AUD,
      signing: signingConfig(),
    });
    verifyRs256(token, RSA_PUBLIC_PEM);
    const { payload } = decodeCompactJws(token);
    expect(payload.iss).toBe(ISS);
    // Exactly one audience — issuer A must not be able to present Exam's
    // delivery to issuer B (D8.5 :1681-1682).
    expect(payload.aud).toBe(AUD);
    expect(payload.jti).toBe(JTI);
    expect(payload.iat).toBe(Math.floor(CREATED_AT.getTime() / 1000));
  });

  it("iat is the row's ENQUEUE instant, never the send instant", async () => {
    const { signExternalResult } = await funnel();
    const token = signExternalResult({
      row: { id: JTI, createdAt: CREATED_AT, payload: PROJECTION },
      issuerKey: AUD,
      signing: signingConfig(),
    });
    const { payload } = decodeCompactJws(token);
    const nowSeconds = Math.floor(Date.now() / 1000);
    expect(payload.iat).toBe(Math.floor(CREATED_AT.getTime() / 1000));
    expect(payload.iat).not.toBe(nowSeconds);
  });

  it("carries the frozen projection as the remaining claims — exactly the nine canonical fields, no exp, no extras", async () => {
    const { signExternalResult } = await funnel();
    const token = signExternalResult({
      row: { id: JTI, createdAt: CREATED_AT, payload: PROJECTION },
      issuerKey: AUD,
      signing: signingConfig(),
    });
    const { payload } = decodeCompactJws(token);
    const envelopeKeys = ["iss", "aud", "jti", "iat"];
    const claimKeys = Object.keys(payload).filter(
      (key) => !envelopeKeys.includes(key),
    );
    expect(claimKeys.sort()).toEqual([...CANONICAL_PROJECTION_KEYS].sort());
    for (const key of CANONICAL_PROJECTION_KEYS) {
      expect(payload[key], `${key} equals the frozen snapshot`).toEqual(
        PROJECTION[key as keyof ExternalResultProjection],
      );
    }
    // A result is an event, not a credential — no exp (D8.5 :1686).
    expect(payload.exp).toBeUndefined();
    // No internal identity beyond the canonical projection (D8.2 :1529-1536).
    for (const banned of [
      "attemptId",
      "candidateId",
      "enrollmentId",
      "examId",
    ]) {
      expect(payload[banned]).toBeUndefined();
    }
  });

  it("retry re-emission carries the SAME claims (same jti, same iat) — claims equality, not byte equality", async () => {
    const { signExternalResult } = await funnel();
    const row = { id: JTI, createdAt: CREATED_AT, payload: PROJECTION };
    const first = decodeCompactJws(
      signExternalResult({
        row,
        issuerKey: AUD,
        signing: signingConfig(),
      }),
    );
    const second = decodeCompactJws(
      signExternalResult({
        row,
        issuerKey: AUD,
        signing: signingConfig(),
      }),
    );
    expect(second.payload).toEqual(first.payload);
    expect(second.header).toMatchObject({
      typ: first.header.typ,
      kid: first.header.kid,
    });
  });

  it("verifies end-to-end as a D8.5 delivery JWS against the deployment trust anchor", async () => {
    const { signExternalResult } = await funnel();
    const token = signExternalResult({
      row: { id: JTI, createdAt: CREATED_AT, payload: PROJECTION },
      issuerKey: AUD,
      signing: signingConfig(),
    });
    verifyRs256(token, RSA_PUBLIC_PEM);
  });

  it("propagates the mechanism's categorized rejection without leaking projection content", async () => {
    const { signExternalResult } = await funnel();
    // An ES-pinned config with an RSA key: the mechanism fails closed as the
    // fixed category — the funnel adds nothing and leaks nothing.
    let caught: unknown;
    try {
      signExternalResult({
        row: { id: JTI, createdAt: CREATED_AT, payload: PROJECTION },
        issuerKey: AUD,
        signing: {
          alg: "ES256",
          privateKey: RSA_PRIVATE,
          kid: KID,
          iss: ISS,
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ExternalResultSignatureError);
    const message = (caught as Error).message;
    expect(message).not.toContain(PROJECTION.externalSubject);
    expect(message).not.toContain(PROJECTION.externalExamKey);
  });
});
