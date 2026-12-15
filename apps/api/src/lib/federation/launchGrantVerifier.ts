import type { Database } from "@exam/db/types";
import { createExamRepo } from "@exam/db/repository/examRepo";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import type { ExternalIssuerRow } from "@exam/db/repository/externalIssuerRepo";
import type { ExternalExamBindingRow } from "@exam/db/repository/externalExamBindingRepo";
import type { Exam } from "@exam/domain";
import {
  decodeLaunchGrantHeader,
  LaunchGrantVerificationError,
  verifyLaunchGrantToken,
  type VerifiedLaunchGrantClaims,
} from "@exam/auth/launchGrant";
import { assertFederatedAdmissionCapability } from "../../product/admissionCapabilityGuard.js";

/**
 * LaunchGrant verification funnel (ADR-031 D4.2, D11.2 :1866-1870, #645).
 *
 * OWNERSHIP: this is THE single `verifyLaunchGrant` — every caller of
 * LaunchGrant verification goes through it (the D11.3 funnel rule anchors on
 * this member-call shape); the authentication plugin and other routes never
 * re-implement any step. The order below is normative and MUST NOT be
 * reordered: an early step that passes must never be able to observe a
 * later step's failure first.
 *
 * Steps 1–2 (structure, typ) come from the mechanism's decode; step 3
 * resolves the issuer row by exact `iss` and requires `enabled` — the row's
 * organization is the deployment's org anchor for everything that follows,
 * and its `algorithm`/`public_key` pin the accepted cryptography (step 4–5,
 * never the token's self-declared alg); steps 6–8 are aud, the server-clock
 * triple and the claim shapes; step 9 resolves the active external exam
 * binding for (issuer, exam_key) and re-checks the exam is live and not
 * roster-declared; step 10 is the deployment ceiling for
 * `admission.federated`.
 *
 * FAILURE SHAPE (D4.2 :1026-1034): any failure throws
 * {@link LaunchGrantRejection} carrying only a COARSE category and the
 * (parsed) issuerKey. The route maps every rejection — these and the
 * in-transaction ones — to the same opaque 401 LAUNCH_GRANT_INVALID and
 * logs exactly category + issuerKey + requestId.
 */

export type LaunchGrantRejectionCategory =
  | "structure"
  | "typ"
  | "issuer"
  | "algorithm"
  | "signature"
  | "audience"
  | "clock"
  | "claims"
  | "binding"
  | "exam_state"
  | "ceiling";

export class LaunchGrantRejection extends Error {
  readonly category: LaunchGrantRejectionCategory;
  /** Parsed iss when available; never any token material. */
  readonly issuerKey: string | null;

  constructor(
    category: LaunchGrantRejectionCategory,
    issuerKey: string | null,
  ) {
    super(`launch grant rejected: ${category}`);
    this.name = "LaunchGrantRejection";
    this.category = category;
    this.issuerKey = issuerKey;
  }
}

export interface LaunchGrantVerification {
  issuer: ExternalIssuerRow;
  examBinding: ExternalExamBindingRow;
  exam: Exam;
  claims: VerifiedLaunchGrantClaims;
}

export async function verifyLaunchGrant(
  deps: { db: Database; audience: string },
  input: { grant: string; now: Date },
): Promise<LaunchGrantVerification> {
  // Steps 1–2: compact structure and typ=exam-launch+jwt. The iss claim is
  // handed over unvalidated; a non-string iss cannot resolve an issuer row
  // and fails step 3.
  let decoded;
  try {
    decoded = decodeLaunchGrantHeader(input.grant);
  } catch (err) {
    if (err instanceof LaunchGrantVerificationError) {
      throw new LaunchGrantRejection(err.category, null);
    }
    throw err;
  }

  // Step 3: exact, case-sensitive issuer resolution (D3.1: issuer_key is
  // deployment-unique). The row must exist AND be enabled — a disabled
  // issuer is the D3.3 kill switch, indistinguishable from any other
  // failure on the wire.
  const issuerKey = typeof decoded.iss === "string" ? decoded.iss : null;
  const issuer =
    issuerKey !== null
      ? await createExternalIssuerRepo(deps.db).findByIssuerKey(issuerKey)
      : null;
  if (!issuer || issuer.status !== "enabled") {
    throw new LaunchGrantRejection("issuer", issuerKey);
  }

  let claims: VerifiedLaunchGrantClaims;
  try {
    // Steps 4–8: the issuer row pins alg + key (+ one previous-key fallback
    // inside the overlap window); aud, clock and claim shapes follow.
    ({ claims } = verifyLaunchGrantToken({
      token: input.grant,
      algorithm: issuer.algorithm,
      publicKey: issuer.publicKey,
      ...(issuer.previousPublicKey !== null
        ? { previousPublicKey: issuer.previousPublicKey }
        : {}),
      ...(issuer.previousKeyExpiresAt !== null
        ? { previousKeyExpiresAt: issuer.previousKeyExpiresAt }
        : {}),
      audience: deps.audience,
      now: input.now,
    }));
  } catch (err) {
    if (err instanceof LaunchGrantVerificationError) {
      throw new LaunchGrantRejection(err.category, issuer.issuerKey);
    }
    throw err;
  }

  // The issuer row anchors the organization for every remaining read.
  const tenant = {
    organizationId: issuer.organizationId,
    auditActorId: "anonymous:federated-launch",
  } as const;

  // Step 9: an ACTIVE exam binding for (issuer, exam_key) resolves the
  // exam; the exam must be live (not canceled/archived) and must not be
  // roster-declared (D2.3/D5.2). Read-only pre-check: the transaction
  // re-verifies under the exam-row lock (D7 step 1).
  const examBinding = await createExternalExamBindingRepo(
    deps.db,
  ).findActiveByIssuerAndExamKey(tenant, issuer.id, claims.exam_key);
  if (!examBinding) {
    throw new LaunchGrantRejection("binding", issuer.issuerKey);
  }
  const exam = (await createExamRepo(deps.db).findById(
    tenant,
    examBinding.examId,
  )) as Exam | null;
  if (
    !exam ||
    (exam.status !== "published" && exam.status !== "open") ||
    exam.controlFlags.requireRosterAdmission
  ) {
    // D4.2 :1019-1021: the launch entry admits onto a LIVE exam only —
    // draft/closed/canceled/archived all fail the same shape (stricter than
    // the Mode C D2.4 arm, which has its own clause).
    throw new LaunchGrantRejection("exam_state", issuer.issuerKey);
  }

  // Step 10: the deployment ceiling gates NEW federated commitments
  // (D11.1); a withdrawn append makes the whole entry indistinguishable
  // from any other same-shape failure. Authentication paths never consult
  // the ceiling — this is the entry, not the session lifetime.
  try {
    assertFederatedAdmissionCapability();
  } catch {
    throw new LaunchGrantRejection("ceiling", issuer.issuerKey);
  }

  return { issuer, examBinding, exam, claims };
}
