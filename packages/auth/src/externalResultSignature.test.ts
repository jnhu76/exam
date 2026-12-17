import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import jwt from "jsonwebtoken";
import type { ExternalResultProjection } from "@exam/contracts";

/**
 * ADR-031 D8.5 (#645, C5.6): the outbound external-result JWS signing
 * mechanism in @exam/auth — the same mechanism family and the same library
 * as the inbound LaunchGrant (D8.5 :1677-1679, "同一套机制与同一个库").
 *
 * The module owns ONLY the signing mechanism (OWNERSHIP mirrors
 * launchGrant.ts:8-14): every parameter — the deployment-pinned algorithm,
 * the result-signing private key, its kid, the federation audience iss, the
 * target issuer aud, the delivery id jti, the enqueue instant iat and the
 * canonical projection — arrives as an explicit argument. Nothing is read
 * from env and the current clock is NEVER consulted: iat is the outbox
 * row's created_at passed in by the caller (D8.5 :1683), so retries and
 * requeues re-emit the SAME claims (D8.5 :1683-1685). No exp — the result
 * is an event, not a credential (D8.5 :1686). Failures are fixed category
 * strings carrying no payload content (the D12 log red line).
 *
 * The mechanism name deliberately avoids the `signExternalResult(` anchor —
 * that member-call shape is the SIGNATURE_VERIFICATION_FUNNEL pattern
 * reserved for the external-result funnel owner (ADR-031 D11.2 :1867-1870),
 * the same naming discipline as verifyLaunchGrantToken vs verifyLaunchGrant
 * (launchGrant.ts:22-25).
 *
 * Red state: packages/auth has no externalResultSignature module and
 * package.json exposes no ./externalResultSignature subpath, so the export
 * test fails at its assertion and every mechanism test fails at the
 * module-contract guard below until the module lands (the same red shape
 * launchGrant.test.ts itself started from).
 */

/** The mechanism contract C5.6 pins (mechanism-level names only; the
 * `signExternalResult(` funnel anchor stays reserved to the api-side
 * external-result funnel, D11.2 :1867-1870). */
interface ExamResultSignatureMechanism {
  signExamResultToken(input: {
    /** Deployment-pinned algorithm; the ONLY source of the emitted alg. */
    alg: "RS256" | "ES256";
    privateKey: string;
    /** Deployment result-signing key id — written into the JWS header (D8.5 :1680-1681). */
    kid: string;
    /** Deployment federation audience. */
    iss: string;
    /** Exactly one target issuer_key (D8.5 :1681-1682). */
    aud: string;
    /** The delivery id (the outbox row id). */
    jti: string;
    /** The outbox row's created_at, in seconds — the caller's enqueue instant. */
    iat: number;
    /** The canonical nine-field projection (D8.2, @exam/contracts). */
    projection: ExternalResultProjection;
  }): string;
  ExternalResultSignatureError: new (message: string) => Error & {
    category: string;
  };
}

async function mechanism(): Promise<ExamResultSignatureMechanism> {
  return (await import("./externalResultSignature.js")) as never;
}

const RS256_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 });
const EC256_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" });

const RSA_PRIVATE = RS256_KEY.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const RSA_PUBLIC = RS256_KEY.publicKey.export({
  type: "spki",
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

const ISS = "https://exam.example.internal/federation";
const AUD = "lab-issuer";
const KID = "exam-result-key-2026-winter";
const JTI = "0b3e6c1e-5f7a-4c2d-9a1b-2e4d6f8a0c3e";
/** A historical enqueue instant — years away from any wall-clock stamp. */
const ENQUEUE_IAT = 1_700_000_000;

const PROJECTION: ExternalResultProjection = {
  schemaVersion: 1,
  issuer: "lab-issuer",
  externalSubject: "subject-7f3a9c",
  externalExamKey: "exam-key-9c2b1d",
  attemptNo: 2,
  totalScore: 87.5,
  passed: true,
  resultVersion: 1,
  completedAt: "2026-06-01T08:30:00.000Z",
};

type SignInput = Parameters<
  ExamResultSignatureMechanism["signExamResultToken"]
>[0];

function signInput(overrides: Partial<SignInput> = {}): SignInput {
  return {
    alg: "RS256",
    privateKey: RSA_PRIVATE,
    kid: KID,
    iss: ISS,
    aud: AUD,
    jti: JTI,
    iat: ENQUEUE_IAT,
    projection: PROJECTION,
    ...overrides,
  };
}

/** Force an algorithm outside the TS union to exercise the runtime closed set. */
function signInputWithAlg(alg: string): SignInput {
  return signInput({ alg } as unknown as Partial<SignInput>);
}

/** Payload claims = the envelope (iss/aud/jti/iat) + the nine projection
 * fields, EXACTLY — nothing added, nothing dropped (D8.5 :1680-1689). */
const EXPECTED_CLAIM_KEYS = [
  "attemptNo",
  "aud",
  "completedAt",
  "externalExamKey",
  "externalSubject",
  "iat",
  "iss",
  "issuer",
  "jti",
  "passed",
  "resultVersion",
  "schemaVersion",
  "totalScore",
].sort();

/** Payload content that must never surface in an error message (D12 red
 * line): the person reference, the exam key, the issuer lane and the score. */
const FORBIDDEN_IN_ERRORS = [
  PROJECTION.externalSubject,
  PROJECTION.externalExamKey,
  PROJECTION.issuer,
  String(PROJECTION.totalScore),
  JTI,
];

describe("@exam/auth externalResultSignature package export", () => {
  it("exposes the ./externalResultSignature subpath export with the three-key entry shape (C5.6)", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { exports: Record<string, Record<string, string>> };
    const entry = pkg.exports["./externalResultSignature"];
    expect(
      entry,
      "@exam/auth must expose ./externalResultSignature as a subpath export (the root export stays mechanism-free)",
    ).toBeDefined();
    for (const key of ["@exam/test-source", "types", "default"]) {
      expect(
        Object.keys(entry ?? {}),
        `the ./externalResultSignature entry must carry the "${key}" key (same shape as ./launchGrant)`,
      ).toContain(key);
    }
  });
});

describe("External result JWS signing mechanism (ADR-031 D8.5)", () => {
  it("signs a compact JWS whose header and claims are exactly the parameters (D8.5 :1680-1689)", async () => {
    const { signExamResultToken } = await mechanism();
    const token = signExamResultToken(signInput());
    expect(typeof token).toBe("string");
    expect(token.split(".")).toHaveLength(3);
    const decoded = jwt.decode(token, { complete: true });
    expect(decoded).not.toBeNull();
    const header = decoded!.header as unknown as Record<string, unknown>;
    const payload = decoded!.payload as Record<string, unknown>;
    // Header = exactly { alg, typ, kid }: typ is the fixed exam-result+jwt,
    // kid is the deployment key id written into the header, alg comes only
    // from the explicit parameter.
    expect(Object.keys(header).sort()).toEqual(["alg", "kid", "typ"]);
    expect(header).toMatchObject({
      alg: "RS256",
      typ: "exam-result+jwt",
      kid: KID,
    });
    // Claims = envelope + the nine projection fields, exactly.
    expect(Object.keys(payload).sort()).toEqual(EXPECTED_CLAIM_KEYS);
    expect(payload).toMatchObject({
      iss: ISS,
      aud: AUD,
      jti: JTI,
      iat: ENQUEUE_IAT,
      schemaVersion: 1,
      issuer: PROJECTION.issuer,
      externalSubject: PROJECTION.externalSubject,
      externalExamKey: PROJECTION.externalExamKey,
      attemptNo: 2,
      totalScore: 87.5,
      passed: true,
      resultVersion: 1,
      completedAt: "2026-06-01T08:30:00.000Z",
    });
  });

  it("stamps iat with the caller's enqueue instant, never the current clock (D8.5 :1683)", async () => {
    const { signExamResultToken } = await mechanism();
    const before = Math.floor(Date.now() / 1000);
    // Fixture guard: if this stops being a historical instant the
    // assertion below no longer distinguishes clock stamping.
    expect(
      ENQUEUE_IAT,
      "the fixture iat must predate the wall clock",
    ).toBeLessThan(before);
    const token = signExamResultToken(signInput({ iat: ENQUEUE_IAT }));
    const payload = jwt.decode(token) as Record<string, unknown>;
    expect(payload.iat).toBe(ENQUEUE_IAT);
  });

  it("emits no exp: the result is an event, not a credential (D8.5 :1686)", async () => {
    const { signExamResultToken } = await mechanism();
    const token = signExamResultToken(signInput());
    const payload = jwt.decode(token, { complete: true })!.payload as Record<
      string,
      unknown
    >;
    expect(payload).not.toHaveProperty("exp");
    expect(Object.keys(payload)).not.toContain("exp");
  });

  it("verifies under the paired public key — the upstream verification model (D8.5 :1677-1678)", async () => {
    const { signExamResultToken } = await mechanism();
    const token = signExamResultToken(signInput());
    const verified = jwt.verify(token, RSA_PUBLIC, {
      algorithms: ["RS256"],
      issuer: ISS,
      audience: AUD,
    }) as Record<string, unknown>;
    expect(verified.jti).toBe(JTI);
    expect(verified.externalSubject).toBe(PROJECTION.externalSubject);
    expect(verified.totalScore).toBe(PROJECTION.totalScore);
  });

  it("signs ES256 when the explicit parameter pins it (closed set RS256|ES256)", async () => {
    const { signExamResultToken } = await mechanism();
    const token = signExamResultToken(
      signInput({ alg: "ES256", privateKey: EC_PRIVATE }),
    );
    const decoded = jwt.decode(token, { complete: true });
    expect((decoded!.header as unknown as Record<string, unknown>).alg).toBe(
      "ES256",
    );
    expect((decoded!.header as unknown as Record<string, unknown>).typ).toBe(
      "exam-result+jwt",
    );
    const verified = jwt.verify(token, EC_PUBLIC, {
      algorithms: ["ES256"],
      issuer: ISS,
      audience: AUD,
    }) as Record<string, unknown>;
    expect(verified.jti).toBe(JTI);
  });

  it("rejects algorithms outside the RS256|ES256 closed set with a fixed-category error", async () => {
    const { signExamResultToken, ExternalResultSignatureError } =
      await mechanism();
    for (const alg of ["HS256", "none", "RS384"]) {
      try {
        signExamResultToken(signInputWithAlg(alg));
        expect.unreachable(`closed set must reject ${alg}`);
      } catch (err) {
        expect(err, `closed set must reject ${alg}`).toBeInstanceOf(
          ExternalResultSignatureError,
        );
        expect((err as Error & { category: string }).category).toBe("alg");
      }
    }
  });

  it("never derives the algorithm from the environment — the explicit parameter alone decides", async () => {
    const { signExamResultToken } = await mechanism();
    // A probe name that is NOT a deployment configuration leaf: if the
    // mechanism ever consulted env for the algorithm, this would alter the
    // emitted header (or throw) instead of honoring the parameter.
    process.env.EXAM_TEST_ENV_ALG_PROBE = "HS256";
    try {
      const token = signExamResultToken(signInput({ alg: "RS256" }));
      const header = jwt.decode(token, { complete: true })!
        .header as unknown as Record<string, unknown>;
      expect(header.alg).toBe("RS256");
      expect(header.typ).toBe("exam-result+jwt");
    } finally {
      delete process.env.EXAM_TEST_ENV_ALG_PROBE;
    }
  });

  it("rejects a key that cannot produce the pinned algorithm with a fixed-category error", async () => {
    const { signExamResultToken, ExternalResultSignatureError } =
      await mechanism();
    try {
      signExamResultToken(signInput({ alg: "ES256", privateKey: RSA_PRIVATE }));
      expect.unreachable("RSA key under ES256 must fail closed");
    } catch (err) {
      expect(err).toBeInstanceOf(ExternalResultSignatureError);
      expect((err as Error & { category: string }).category).toBe("key");
    }
  });

  it("error messages are fixed category strings with no payload content (D12 red line)", async () => {
    const { signExamResultToken, ExternalResultSignatureError } =
      await mechanism();
    const capture = (input: SignInput): string => {
      try {
        signExamResultToken(input);
        return expect.unreachable("expected a signing rejection") as never;
      } catch (err) {
        expect(err).toBeInstanceOf(ExternalResultSignatureError);
        return (err as Error).message;
      }
    };
    const algFailure = capture(signInputWithAlg("HS256"));
    const keyFailure = capture(
      signInput({ alg: "ES256", privateKey: RSA_PRIVATE }),
    );
    for (const message of [algFailure, keyFailure]) {
      for (const forbidden of FORBIDDEN_IN_ERRORS) {
        expect(
          message,
          `error message must not carry payload content (${forbidden})`,
        ).not.toContain(forbidden);
      }
    }
    // Fixed strings: the same failure re-throws the same message — no
    // contextual detail, no library chatter.
    expect(capture(signInputWithAlg("HS256"))).toBe(algFailure);
    expect(capture(signInput({ alg: "ES256", privateKey: RSA_PRIVATE }))).toBe(
      keyFailure,
    );
  });

  it("re-emits identical header and claims for identical parameters — retry and requeue semantics (D8.5 :1683-1685)", async () => {
    const { signExamResultToken } = await mechanism();
    const first = signExamResultToken(signInput());
    const second = signExamResultToken(signInput());
    const decodedFirst = jwt.decode(first, { complete: true });
    const decodedSecond = jwt.decode(second, { complete: true });
    // The claims are fully parameter-determined: a requeue at a later wall
    // clock still declares the same iat/jti/aud/projection. (Signature
    // bytes are not compared — ES256 randomizes them, D8.5 :1684-1685.)
    expect(decodedSecond).toEqual(decodedFirst);
  });

  it("exposes no signExternalResult anchor member (D11.2 :1867-1870)", async () => {
    const mod =
      (await import("./externalResultSignature.js")) as unknown as Record<
        string,
        unknown
      >;
    expect(Object.keys(mod)).not.toContain("signExternalResult");
    expect(mod.signExternalResult).toBeUndefined();
  });
});
