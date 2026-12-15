import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
} from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { adminApiToken, adminPost } from "./flow";
import { seedProvisionalExam } from "./provisional";

/**
 * Non-UI preparation for the federated launch MAIN PATH (#645 C4.10,
 * ADR-031 D3.1/D4.1/D5.1/D6/D7; P10).
 *
 * Everything the upstream system would provide is generated TEST-SIDE with
 * node:crypto: the issuer key pair (`generateKeyPairSync`, RS256/ES256 — the
 * issuer row's closed algorithm set) and the LaunchGrant itself (hand-signed
 * three-segment JWS in the frozen D4.1 wire format). @exam/e2e deliberately
 * has NO jsonwebtoken dependency: the journey's tokens are built from the
 * D4.1 table directly, so a verifier regression cannot hide behind the very
 * library the mechanism shares with account JWTs.
 *
 * The deployment side is seeded through the REAL admin commands (issuer
 * create, exam binding, E0 provision + identity bind, enrollment) — the same
 * production write paths an operator drives. The exam shape reuses
 * `seedProvisionalExam` (published/open, no `requireRosterAdmission` — D4.2
 * step 9's live-exam precondition), and the E0 identity resolves without
 * either JIT flag (D6).
 *
 * The federation audience is the deployment-level value the API booted with
 * (`FEDERATION_AUDIENCE`, D3.1 :868-869). The pilot lanes provide it as
 * `E2E_FEDERATION_AUDIENCE` (run.sh maps it to the API process; the CI
 * e2e-pilot job sets both), so the fixture fails here with a pointed message
 * instead of surfacing as an opaque 401 LAUNCH_GRANT_INVALID in the browser.
 *
 * The browser journey pins RS256; the ES256 branch of the key material and
 * signer keeps the helper complete over the issuer algorithm closed set and
 * is exercised at the mechanism/API layer by the @exam/auth and federation
 * route tests.
 */

export type FederatedIssuerAlgorithm = "RS256" | "ES256";

export interface FederatedIssuerKeyMaterial {
  algorithm: FederatedIssuerAlgorithm;
  publicKeyPem: string;
  privateKeyPem: string;
  /** hex SHA-256 of the exact SPKI PEM string the server stores (D3.1). */
  keyFingerprint: string;
}

export function generateIssuerKeyMaterial(
  algorithm: FederatedIssuerAlgorithm,
): FederatedIssuerKeyMaterial {
  const { publicKey, privateKey } =
    algorithm === "RS256"
      ? generateKeyPairSync("rsa", { modulusLength: 2048 })
      : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKeyPem = publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  return {
    algorithm,
    publicKeyPem,
    privateKeyPem: privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString(),
    // The server validates the fingerprint against the SAME convention as
    // `hashToken` (packages/auth/src/tokens.ts): hex SHA-256, utf8.
    keyFingerprint: createHash("sha256")
      .update(publicKeyPem, "utf8")
      .digest("hex"),
  };
}

const LAUNCH_GRANT_TYP = "exam-launch+jwt";
/** exp − iat ≤ 300 s (D4.1 :989); the journey default stays inside it. */
const MAX_TTL_SECONDS = 300;
const DEFAULT_TTL_SECONDS = 240;

export interface LaunchGrantInput {
  material: FederatedIssuerKeyMaterial;
  /** The `iss` claim; must equal the issuer row's issuer_key (D4.1). */
  issuerKey: string;
  /** The `aud` claim; exact equality with the deployment audience (D4.2). */
  audience: string;
  /** The `sub` claim — the external identity (1–255 chars). */
  subject: string;
  /** The `exam_key` claim (1–200 chars). */
  examKey: string;
  now: Date;
  /** Defaults to a fresh 128-bit random value per grant (16–128 chars). */
  jti?: string;
  /** Defaults to 240 s; hard-capped at the D4.1 maximum. */
  ttlSeconds?: number;
}

/**
 * Hand-signs a D4.1 LaunchGrant: a three-segment compact JWS whose header is
 * `{ alg: <issuer algorithm>, typ: exam-launch+jwt }` and whose claims are
 * exactly the frozen D4.1 set — no authorization claims (they MUST be
 * ignored by the verifier), no display claims (they must never reach
 * storage/audit/logs).
 */
export function signLaunchGrant(input: LaunchGrantInput): string {
  const ttl = input.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  if (ttl > MAX_TTL_SECONDS) {
    throw new Error(`LaunchGrant TTL is capped at ${MAX_TTL_SECONDS}s (D4.1)`);
  }
  const jti = input.jti ?? randomBytes(16).toString("base64url");
  const iat = Math.floor(input.now.getTime() / 1000);
  const header = { alg: input.material.algorithm, typ: LAUNCH_GRANT_TYP };
  const claims = {
    iss: input.issuerKey,
    sub: input.subject,
    aud: input.audience,
    iat,
    exp: iat + ttl,
    jti,
    exam_key: input.examKey,
  };
  const encode = (value: object): string =>
    Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const signingInput = `${encode(header)}.${encode(claims)}`;
  const signature = cryptoSign(
    "sha256",
    Buffer.from(signingInput, "utf8"),
    input.material.algorithm === "ES256"
      ? // JWS ES256 wants the raw r||s form, not Node's default DER.
        { key: input.material.privateKeyPem, dsaEncoding: "ieee-p1363" }
      : // RSASSA-PKCS1-v1_5 over SHA-256 is exactly RS256.
        input.material.privateKeyPem,
  ).toString("base64url");
  return `${signingInput}.${signature}`;
}

export interface FederatedLaunchFixture {
  examId: string;
  examTitle: string;
  issuerId: string;
  issuerKey: string;
  externalExamKey: string;
  subject: string;
  audience: string;
  material: FederatedIssuerKeyMaterial;
}

/**
 * One admin-command wrapper with a pointed failure surface; the caller-side
 * status assertions are the seed's own contract, not server behavior.
 */
async function adminPostOrThrow(
  request: APIRequestContext,
  token: string,
  path: string,
  data: unknown,
): Promise<Record<string, unknown>> {
  const response = await adminPost(request, token, path, data);
  if (!response.ok()) {
    throw new Error(
      `admin POST ${path} failed: ${response.status()} ${await response.text()}`,
    );
  }
  return (await response.json()) as Record<string, unknown>;
}

/**
 * Seeds a full E0 federated launch fixture: exam (seedProvisionalExam shape)
 * + RS256 issuer + exam binding + provisioned federated profile + staff
 * identity binding + enrollment. Every step is one REAL admin command, so a
 * fixture failure names the exact production endpoint that refused.
 */
export async function seedFederatedLaunchFixture(
  request: APIRequestContext,
  unique: string,
): Promise<FederatedLaunchFixture> {
  const audience = process.env.E2E_FEDERATION_AUDIENCE;
  if (!audience) {
    throw new Error(
      "E2E_FEDERATION_AUDIENCE is required: the federated pilot lane appends admission.federated, whose API boot requires FEDERATION_AUDIENCE (D3.1 :868-869); run.sh maps the same value",
    );
  }
  const token = await adminApiToken(request);
  const exam = await seedProvisionalExam(request, unique);

  const material = generateIssuerKeyMaterial("RS256");
  const issuerKey = `e2e-federation-${unique}`;
  const issuer = await adminPostOrThrow(
    request,
    token,
    "/api/integration/issuers",
    {
      issuerKey,
      displayName: `E2E Federation ${unique}`,
      algorithm: material.algorithm,
      publicKey: material.publicKeyPem,
      keyFingerprint: material.keyFingerprint,
    },
  );

  const externalExamKey = `e2e-exam-${unique}`;
  await adminPostOrThrow(
    request,
    token,
    `/api/integration/issuers/${String(issuer.id)}/exam-bindings`,
    { externalExamKey, examId: exam.examId },
  );

  const provisioned = await adminPostOrThrow(
    request,
    token,
    "/api/integration/candidates/provision",
    {},
  );
  const subject = `e2e-subject-${unique}`;
  await adminPostOrThrow(
    request,
    token,
    `/api/candidates/${String(provisioned.candidateId)}/external-identities`,
    {
      issuerId: issuer.id,
      externalSubject: subject,
      basis: "e2e federated launch fixture (E0 pre-provisioned identity)",
    },
  );

  await adminPostOrThrow(
    request,
    token,
    `/api/exams/${exam.examId}/enrollments`,
    {
      candidateIds: [provisioned.candidateId],
    },
  );

  return {
    examId: exam.examId,
    examTitle: exam.examTitle,
    issuerId: String(issuer.id),
    issuerKey,
    externalExamKey,
    subject,
    audience,
    material,
  };
}

/**
 * Signs a fresh one-time grant against the fixture (new `jti` per call), so
 * the re-launch leg mints a genuinely new grant for the same
 * (issuer, subject, exam).
 */
export function signFixtureLaunchGrant(
  fixture: FederatedLaunchFixture,
  options: { now?: Date } = {},
): string {
  return signLaunchGrant({
    material: fixture.material,
    issuerKey: fixture.issuerKey,
    audience: fixture.audience,
    subject: fixture.subject,
    examKey: fixture.externalExamKey,
    now: options.now ?? new Date(),
  });
}
