import { createPublicKey } from "node:crypto";
import { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { ErrorResponseSchema } from "@exam/contracts";
import { AuditAction, Permission } from "@exam/authz";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { executeInTransaction } from "@exam/db/types";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import { createExternalResultOutboxRepo } from "@exam/db/repository/externalResultOutboxRepo";
import type { ExternalResultDeliveryDiagnosticRow } from "@exam/db/repository/externalResultOutboxRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createLaunchGrantRepo } from "@exam/db/repository/launchGrantRepo";
import { createExamRepo } from "@exam/db/repository/examRepo";
import {
  AppError,
  ConflictError,
  NotFoundError,
  PermissionDeniedError,
  ValidationError,
} from "@exam/domain";
import type { Exam, RequestContext } from "@exam/domain";
import { getRuntimeConfig } from "../config/runtimeConfig.js";
import { getResolvedProductConfiguration } from "../product/compositionRoot.js";
import {
  assertExternalResultDeliveryCapability,
  assertFederatedAdmissionCapability,
} from "../product/admissionCapabilityGuard.js";
import { recordAtomicHttpAudit } from "../audit/auditWriter.js";
import { buildErrorResponse } from "../lib/errorResponse.js";
import { ensureTargetOrg, getRequestContext } from "./helpers.js";

/**
 * Integration admin surface (ADR-031 D3.2/D5.1/D5.2/D12, #645 PR-4 C4.5 +
 * PR-5 C5.8): the operator commands for the federated integration — issuer
 * trust roots, Pull API key rotation (D3.2 :886/D8.6), the delivery
 * diagnostics read face and the dead-letter requeue (D8.4/D12), the
 * deployment integration read surface (federation audience and result
 * signing public key halves), exam bindings,
 * account-less candidate provision, identity bind/unbind and the two-step
 * privileged rebind.
 *
 * PROTOCOL (frozen by the ADR):
 *  - Every command writes its D12 audit row in the SAME transaction as the
 *    write (D3.2 :911) — an audit failure rolls the command back.
 *  - Every Mode D write transaction runs with EXPLICIT READ COMMITTED (the
 *    D2.7/launch precedent): bind must SEE a JIT binding committed while it
 *    waited on the issuer row (D5.1 :1059-1060) and the rebind review must
 *    SEE an unbind committed during its lock wait (D5.1 :1124-1128).
 *  - Unified lock order (D7 :1340-1355): 考试行 → 签发方 → 考试绑定 →
 *    身份绑定 → 考生档案. Exam-binding commands take the exam row FIRST
 *    (:1351) so they serialize against clearance and launch; bind takes the
 *    issuer row first (:1349); unbind never touches the profile (:1350);
 *    the review locks 签发方 → 身份绑定 → 目标/来源档案 (:1352).
 *  - The rebind reviewer is resolved from the AUTHENTICATED CONTEXT, never
 *    from a request field (D3.2 :901-903); both rebind commands must pass
 *    the `to` candidate's bind capability (D5.1 :1119-1121).
 *  - Failures map per D3.2 :921-923: cross-org/missing targets 404, state
 *    and unique conflicts 409, validation 400, ceiling refusals through the
 *    same guard as the other new federated commitments.
 *  - Creating or enabling an issuer and creating an exam binding are the
 *    NEW commitments under `admission.federated` on this surface (D3.2
 *    :912-915, R2 discipline); updates, JIT grants, revocations, unbinds
 *    and corrections are not ceiling-gated. Provisioning a federated
 *    candidate is INTENTIONALLY not a ceiling commitment either — its
 *    abuse boundary is the Admin-only capability gate plus the
 *    same-transaction audit (D3.2 :911), matching the D3.2 ceiling list.
 *    Configuring a webhook endpoint is validated here (D3.2 :916-920);
 *    its `integration.external_result` ceiling slot lands with the PR-5
 *    slice.
 */

const cookieAuth = [{ cookieAuth: [] }] as const;

const uuidParams = z.object({ id: z.string().uuid() });
const issuerParams = z.object({ issuerId: z.string().uuid() });
const examBindingParams = z.object({ bindingId: z.string().uuid() });
const rebindRequestParams = z.object({ requestId: z.string().uuid() });

const createIssuerBodySchema = z.object({
  issuerKey: z.string().min(1).max(255),
  displayName: z.string().min(1).max(200),
  algorithm: z.enum(["RS256", "ES256"]),
  publicKey: z.string().min(1),
  keyFingerprint: z.string().min(1),
  webhookEndpointUrl: z.string().optional(),
});

const updateIssuerBodySchema = z
  .object({
    displayName: z.string().min(1).max(200).optional(),
    webhookEndpointUrl: z.string().optional(),
  })
  .refine(
    (body) =>
      body.displayName !== undefined || body.webhookEndpointUrl !== undefined,
    {
      message: "at least one of displayName or webhookEndpointUrl is required",
    },
  );

const issuerJitBodySchema = z.object({ allowJit: z.boolean() });

const emptyBodySchema = z.object({}).strict();

const issuerEnableBodySchema = z.object({
  expectedKeyFingerprint: z.string().min(1),
});

const issuerKeyRotateBodySchema = z.object({
  publicKey: z.string().min(1),
  keyFingerprint: z.string().min(1),
  algorithm: z.enum(["RS256", "ES256"]).optional(),
  // D3.4 :953-956: the overlap window must be explicit and bounded — the
  // schema bound IS the 24h rule; beyond it the command is invalid input.
  overlapSeconds: z
    .number()
    .int()
    .positive()
    .max(24 * 3_600)
    .optional(),
});

const createExamBindingBodySchema = z.object({
  externalExamKey: z.string().min(1).max(200),
  examId: z.string().uuid(),
  allowJitEnrollment: z.boolean().optional(),
});

const updateExamBindingBodySchema = z.object({
  allowJitEnrollment: z.boolean(),
});

const provisionBodySchema = z.object({}).strict();

const bindBodySchema = z.object({
  issuerId: z.string().uuid(),
  externalSubject: z.string().min(1).max(255),
  basis: z.string().min(1).max(1_000),
  token: z.string().min(1).optional(),
});

const unbindBodySchema = z.object({
  basis: z.string().min(1).max(1_000),
});

const rebindRequestBodySchema = z.object({
  identityBindingId: z.string().uuid(),
  toCandidateProfileId: z.string().uuid(),
});

const rebindApproveBodySchema = z.object({
  token: z.string().min(1).optional(),
});

const rebindCancelBodySchema = z.object({}).strict();

const issuerResponseSchema = z.object({
  id: z.string().uuid(),
  issuerKey: z.string(),
  displayName: z.string(),
  algorithm: z.enum(["RS256", "ES256"]),
  keyFingerprint: z.string(),
  status: z.enum(["enabled", "disabled"]),
  allowJit: z.boolean(),
  webhookEndpointUrl: z.string().nullable(),
});

// D3.2 :896: the deployment read face carries the result signing public
// key / algorithm / kid alongside the federation audience. Null for
// deployments that never appended integration.external_result — the route
// stays usable without the capability.
const resultSigningResponseSchema = z.object({
  alg: z.enum(["RS256", "ES256"]),
  kid: z.string(),
  publicKey: z.string(),
});

const deploymentResponseSchema = z.object({
  federationAudience: z.string(),
  resultSigning: resultSigningResponseSchema.nullable(),
});

const examBindingResponseSchema = z.object({
  id: z.string().uuid(),
  issuerId: z.string().uuid(),
  externalExamKey: z.string(),
  examId: z.string().uuid(),
  allowJitEnrollment: z.boolean(),
  status: z.enum(["active", "revoked"]),
});

const provisionResponseSchema = z.object({
  candidateId: z.string().uuid(),
  source: z.literal("federated"),
});

const bindResponseSchema = z.object({
  bindingId: z.string().uuid(),
  message: z.string(),
});

const unbindResponseSchema = z.object({
  bindingId: z.string().uuid(),
  status: z.literal("revoked"),
});

const rebindRequestResponseSchema = z.object({
  requestId: z.string().uuid(),
  status: z.literal("pending"),
});

const rebindDoneResponseSchema = z.object({
  requestId: z.string().uuid(),
  status: z.enum(["approved", "cancelled"]),
});

// C5.8 external-result admin surface (D3.2 :886/:895): the Pull API key
// rotation response returns the ONE-TIME plaintext (same convention as the
// admission ticket); the delivery diagnostics face is the CONTROLLED
// projection — no payload snapshot field exists at all. The status values
// mirror the table's CHECK constraint (external_result_outbox_status_check).
const DELIVERY_STATUSES = [
  "pending",
  "processing",
  "retry_wait",
  "sent",
  "dead",
  "cancelled",
] as const;

const resultDeliveryListQuerySchema = z.object({
  issuerId: z.string().uuid().optional(),
  status: z.enum(DELIVERY_STATUSES).optional(),
  // Bounded read (the repo clamps to [1, 100], newest first): the delivery
  // table grows linearly, so the console window never serializes the org's
  // whole delivery history.
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const pullKeyRotateResponseSchema = z.object({
  issuerId: z.string().uuid(),
  apiKey: z.string().min(1),
});

const deliveryDiagnosticResponseSchema = z.object({
  id: z.string().uuid(),
  issuerId: z.string().uuid(),
  externalSubject: z.string(),
  externalExamKey: z.string(),
  attemptNo: z.number().int(),
  resultVersion: z.number().int(),
  status: z.enum(DELIVERY_STATUSES),
  attemptCount: z.number().int(),
  maxAttempts: z.number().int(),
  lockedAt: z.string().nullable(),
  lockedBy: z.string().nullable(),
  nextAttemptAt: z.string().nullable(),
  sentAt: z.string().nullable(),
  lastStatusCode: z.number().int().nullable(),
  lastError: z.string().nullable(),
  cancelReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const deliveryListResponseSchema = z.array(deliveryDiagnosticResponseSchema);

const requeueResponseSchema = z.object({
  deliveryId: z.string().uuid(),
  status: z.literal("pending"),
});

const deliveryParams = z.object({ deliveryId: z.string().uuid() });

const errorResponses = {
  400: ErrorResponseSchema,
  403: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
} as const;

/**
 * D3.2 :916-920: the webhook endpoint must be an absolute http(s) URL
 * without userinfo and without a fragment. `new URL` already rejects
 * relative references, so each remaining defect is one explicit check.
 */
function assertWebhookEndpointUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ValidationError(
      "webhook_endpoint_url must be an absolute http(s) URL",
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ValidationError(
      "webhook_endpoint_url must be an absolute http(s) URL",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new ValidationError("webhook_endpoint_url must not carry userinfo");
  }
  if (url.hash !== "") {
    throw new ValidationError("webhook_endpoint_url must not carry a fragment");
  }
}

/**
 * D3.2 :896 / D8.5 :1680-1681: the deployment read face exposes the result
 * signing public key, algorithm and kid so the operator can hand them to
 * the upstream integration, which selects the verification key by kid. The
 * authority for "this deployment has a result-signing configuration" is the
 * same deployment ceiling the delivery loop reads (a deployment that never
 * appended integration.external_result has none, whatever raw env strings
 * exist); the public half is then derived at read time from the same three
 * signing leaves the loop signs with. The private key never leaves the
 * config (D12 :1957-1961).
 */
function resolveDeploymentResultSigning(): {
  alg: "RS256" | "ES256";
  kid: string;
  publicKey: string;
} | null {
  if (
    !getResolvedProductConfiguration().allows("integration.external_result")
  ) {
    return null;
  }
  const signing = getRuntimeConfig().externalResult;
  if (
    signing.signingPrivateKey === "" ||
    signing.signingAlgorithm === "" ||
    signing.signingKid === ""
  ) {
    return null;
  }
  return {
    alg: signing.signingAlgorithm,
    kid: signing.signingKid,
    publicKey: createPublicKey(signing.signingPrivateKey)
      .export({ type: "spki", format: "pem" })
      .toString(),
  };
}

/**
 * D3.2 :916-920: the public key must parse for the issuer's algorithm and
 * the submitted fingerprint must match it. The fingerprint is the SHA-256
 * hex digest of the stored PEM text (`hashToken`), the same convention the
 * repository fixtures and the launch evidence rows already freeze.
 */
function assertIssuerTrustRoot(
  algorithm: "RS256" | "ES256",
  publicKey: string,
  keyFingerprint: string,
): void {
  if (!publicKey.startsWith("-----BEGIN PUBLIC KEY-----")) {
    throw new ValidationError("public_key must be a PEM SPKI public key");
  }
  let parsed: ReturnType<typeof createPublicKey>;
  try {
    parsed = createPublicKey(publicKey);
  } catch {
    throw new ValidationError(
      "public_key must parse as a public key for the declared algorithm",
    );
  }
  const keyType = parsed.asymmetricKeyType;
  const fitsAlgorithm =
    algorithm === "RS256"
      ? keyType === "rsa"
      : keyType === "ec" &&
        parsed.asymmetricKeyDetails?.namedCurve === "prime256v1";
  if (!fitsAlgorithm) {
    throw new ValidationError(
      `public_key does not match the ${algorithm} algorithm`,
    );
  }
  if (hashToken(publicKey) !== keyFingerprint) {
    throw new ValidationError("key_fingerprint does not match public_key");
  }
}

/**
 * D5.1 :1104 / D2.6: a provisional target's ONLY valid verification basis
 * is its consumed admission ticket. The plaintext travels in the request
 * body only and never reaches storage or the audit ledger; the digest must
 * resolve, the ticket must be consumed, and the session it minted must
 * belong to THIS profile.
 */
async function assertConsumedAdmissionTicket(
  db: Parameters<typeof createAdmissionCredentialRepo>[0],
  ctx: RequestContext,
  token: string,
  candidateProfileId: string,
): Promise<string> {
  const credential = await createAdmissionCredentialRepo(db).findByTokenDigest(
    hashToken(token),
  );
  const session =
    credential && credential.consumedAt !== null
      ? await createAdmissionSessionRepo(db).findLatestByCredentialId(
          ctx,
          credential.id,
        )
      : null;
  if (
    !credential ||
    credential.consumedAt === null ||
    !session ||
    session.candidateProfileId !== candidateProfileId
  ) {
    throw new ConflictError("admission ticket is invalid or unavailable");
  }
  return credential.id;
}

function toIssuerResponse(row: {
  id: string;
  issuerKey: string;
  displayName: string;
  algorithm: "RS256" | "ES256";
  keyFingerprint: string;
  status: "enabled" | "disabled";
  allowJit: boolean;
  webhookEndpointUrl: string | null;
}) {
  return {
    id: row.id,
    issuerKey: row.issuerKey,
    displayName: row.displayName,
    algorithm: row.algorithm,
    keyFingerprint: row.keyFingerprint,
    status: row.status,
    allowJit: row.allowJit,
    webhookEndpointUrl: row.webhookEndpointUrl,
  };
}

function toExamBindingResponse(row: {
  id: string;
  issuerId: string;
  externalExamKey: string;
  examId: string;
  allowJitEnrollment: boolean;
  status: "active" | "revoked";
}) {
  return {
    id: row.id,
    issuerId: row.issuerId,
    externalExamKey: row.externalExamKey,
    examId: row.examId,
    allowJitEnrollment: row.allowJitEnrollment,
    status: row.status,
  };
}

function bindingIdentityConflict(): AppError {
  // D5.1 :1059-1060: one external identity maps to at most one candidate and
  // one candidate holds at most one external identity per issuer — the
  // named conflict, never the raw unique-index rejection.
  return new AppError(
    "external identity already bound to another candidate",
    "EXTERNAL_IDENTITY_CONFLICT",
    409,
  );
}

/** D5.1 :1099-1106: the bind confirmation states BOTH delegations. */
const BIND_CONFIRMATION =
  "已绑定外部身份。自即日起：该签发方对其命名空间内此身份的断言可作为该档案的入场依据；" +
  "同时该签发方获得读取该档案已可见结果投影的授权。";

/**
 * Parks the CURRENT transaction on the issuer row — the unified-order
 * serialization point every identity command and the launch share (D7
 * :1340-1355) — and returns the row. NULL means the issuer is unknown or
 * belongs to another organization: callers that receive the id FROM THE
 * REQUEST (bind, exam-binding create) must map null to 404 (D3.2 :921 —
 * the composite FK would otherwise surface as a 500); callers that derive
 * the id from an already-verified binding row may ignore it (the FK
 * guarantees existence).
 */
async function lockIssuerRow(
  tx: Parameters<typeof createExternalIssuerRepo>[0],
  ctx: RequestContext,
  issuerId: string,
): Promise<
  Awaited<
    ReturnType<ReturnType<typeof createExternalIssuerRepo>["findByIdForUpdate"]>
  >
> {
  return createExternalIssuerRepo(tx).findByIdForUpdate(ctx, issuerId);
}

/**
 * Maps the repository's diagnostic projection to the wire shape — dates as
 * ISO strings, everything else verbatim. There is deliberately no payload
 * field to map: the controlled projection never carries it.
 */
function toDeliveryDiagnosticResponse(
  row: ExternalResultDeliveryDiagnosticRow,
) {
  return {
    id: row.id,
    issuerId: row.issuerId,
    externalSubject: row.externalSubject,
    externalExamKey: row.externalExamKey,
    attemptNo: row.attemptNo,
    resultVersion: row.resultVersion,
    status: row.status,
    attemptCount: row.attemptCount,
    maxAttempts: row.maxAttempts,
    lockedAt: row.lockedAt?.toISOString() ?? null,
    lockedBy: row.lockedBy,
    nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
    sentAt: row.sentAt?.toISOString() ?? null,
    lastStatusCode: row.lastStatusCode,
    lastError: row.lastError,
    cancelReason: row.cancelReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const integrationAdminRoutes: FastifyPluginAsync = async (fastify) => {
  /**
   * POST /integration/issuers — create an issuer trust root. Dual
   * permission: the flat gate carries IntegrationIssuerManage; the ∧
   * IntegrationIssuerKeyManage half is enforced here from the same resolved
   * authority (one capability predicate, D3.2 :882).
   */
  fastify.post(
    "/integration/issuers",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationIssuerManage),
      ],
      schema: {
        body: createIssuerBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          201: issuerResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsed = createIssuerBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      // D3.2 :912-915: a new issuer is a NEW federated commitment.
      assertFederatedAdmissionCapability();
      if (!ctx.capabilities.includes(Permission.IntegrationIssuerKeyManage)) {
        throw new PermissionDeniedError(
          "issuer creation additionally requires integration.issuer.key.manage",
        );
      }
      assertIssuerTrustRoot(
        parsed.data.algorithm,
        parsed.data.publicKey,
        parsed.data.keyFingerprint,
      );
      if (parsed.data.webhookEndpointUrl !== undefined) {
        assertWebhookEndpointUrl(parsed.data.webhookEndpointUrl);
        // D11.1 :1817-1820: promising a webhook target is a NEW external
        // result commitment — the deployment ceiling must admit
        // integration.external_result (authoritative write-guard family,
        // same-shaped assert as the sibling admission capabilities).
        assertExternalResultDeliveryCapability();
      }
      const issuer = await executeInTransaction(fastify.db, async (tx) => {
        const row = await createExternalIssuerRepo(tx).create(ctx, {
          issuerKey: parsed.data.issuerKey,
          displayName: parsed.data.displayName,
          algorithm: parsed.data.algorithm,
          publicKey: parsed.data.publicKey,
          keyFingerprint: parsed.data.keyFingerprint,
          ...(parsed.data.webhookEndpointUrl !== undefined
            ? { webhookEndpointUrl: parsed.data.webhookEndpointUrl }
            : {}),
        });
        await recordAtomicHttpAudit(tx, request, ctx, {
          action: AuditAction.IntegrationIssuerCreate,
          targetType: "external_issuer",
          targetId: row.id,
          metadata: { issuerId: row.id },
        });
        return row;
      });
      return reply.code(201).send(toIssuerResponse(issuer));
    },
  );

  /**
   * PATCH /integration/issuers/:issuerId — rename / reconfigure the webhook
   * endpoint through the SAME validation point. Configuring a webhook target
   * is a NEW `integration.external_result` commitment, so it passes the
   * authoritative write-guard family beside the format check (D11.1
   * :1817-1820); clearing the endpoint, renaming or disabling the issuer is
   * not a new commitment and stays available under any ceiling (R2).
   */
  fastify.patch(
    "/integration/issuers/:issuerId",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationIssuerManage),
      ],
      schema: {
        params: issuerParams,
        body: updateIssuerBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: issuerResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedBody = updateIssuerBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const parsedParams = issuerParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      if (parsedBody.data.webhookEndpointUrl !== undefined) {
        assertWebhookEndpointUrl(parsedBody.data.webhookEndpointUrl);
        // Same new-commitment ceiling as the create path (D11.1 :1817-1820).
        assertExternalResultDeliveryCapability();
      }
      const issuer = await executeInTransaction(fastify.db, async (tx) => {
        const row = await createExternalIssuerRepo(tx).updateProfile(ctx, {
          issuerId: parsedParams.data.issuerId,
          ...(parsedBody.data.displayName !== undefined
            ? { displayName: parsedBody.data.displayName }
            : {}),
          ...(parsedBody.data.webhookEndpointUrl !== undefined
            ? { webhookEndpointUrl: parsedBody.data.webhookEndpointUrl }
            : {}),
          now: fastify.now(),
        });
        if (!row) {
          throw new NotFoundError("external issuer not found");
        }
        await recordAtomicHttpAudit(tx, request, ctx, {
          action: AuditAction.IntegrationIssuerUpdate,
          targetType: "external_issuer",
          targetId: row.id,
          metadata: { issuerId: row.id },
        });
        return row;
      });
      return reply.send(toIssuerResponse(issuer));
    },
  );

  /**
   * PUT /integration/issuers/:issuerId/jit — grant/revoke the issuer-level
   * JIT authorization; the audit records the before/after values (D3.2
   * :887).
   */
  fastify.put(
    "/integration/issuers/:issuerId/jit",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationJitGrantManage),
      ],
      schema: {
        params: issuerParams,
        body: issuerJitBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: issuerResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedBody = issuerJitBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const parsedParams = issuerParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const issuer = await executeInTransaction(fastify.db, async (tx) => {
        const outcome = await createExternalIssuerRepo(tx).setAllowJit(ctx, {
          issuerId: parsedParams.data.issuerId,
          allowJit: parsedBody.data.allowJit,
          now: fastify.now(),
        });
        if (!outcome) {
          throw new NotFoundError("external issuer not found");
        }
        const { row, previousAllowJit } = outcome;
        // D3.2 :887: the before/after values ride the audit exactly when
        // the grant actually changed.
        const jitChanged = previousAllowJit !== parsedBody.data.allowJit;
        await recordAtomicHttpAudit(tx, request, ctx, {
          action: AuditAction.IntegrationIssuerUpdate,
          targetType: "external_issuer",
          targetId: row.id,
          metadata: jitChanged
            ? {
                issuerId: row.id,
                previousAllowJit,
                allowJit: parsedBody.data.allowJit,
              }
            : { issuerId: row.id },
        });
        return row;
      });
      return reply.send(toIssuerResponse(issuer));
    },
  );

  /**
   * POST /integration/issuers/:issuerId/disable — the D3.3 kill switch, in
   * ONE transaction under EXPLICIT READ COMMITTED: the issuer row is taken
   * first (D7 :1348 签发方 → 其会话), every unrevoked session the issuer
   * granted (via its launch grants) is revoked, and the audit row records
   * the revoked count and the frozen disabled fingerprint. The batch revoke
   * is the ONLY source of immediacy — the authentication path never re-reads
   * the issuer status per request (D3.3 :939) — and while this transaction
   * holds the issuer lock until commit, no concurrent launch can insert a
   * session the revoke would miss; READ COMMITTED still makes a launch that
   * COMMITTED while this command waited on the lock visible to the revoke
   * (an RR snapshot taken before the wait would leave a live session on a
   * disabled issuer). Disabling twice is a state conflict (409).
   */
  fastify.post(
    "/integration/issuers/:issuerId/disable",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationIssuerManage),
      ],
      schema: {
        params: issuerParams,
        body: emptyBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: issuerResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedParams = issuerParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const issuer = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const row = await lockIssuerRow(tx, ctx, parsedParams.data.issuerId);
          if (!row) {
            throw new NotFoundError("external issuer not found");
          }
          const sessionIds = await createLaunchGrantRepo(
            tx,
          ).listActiveSessionIdsByIssuerId(ctx, row.id);
          const revokedSessionCount = await createAdmissionSessionRepo(
            tx,
          ).revokeByIds(ctx, sessionIds, fastify.now());
          const disabled = await createExternalIssuerRepo(tx).disable(ctx, {
            issuerId: row.id,
            disabledBy: ctx.actorId,
            disabledKeyFingerprint: row.keyFingerprint,
            now: fastify.now(),
          });
          if (!disabled) {
            throw new ConflictError("external issuer is already disabled");
          }
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationIssuerDisable,
            targetType: "external_issuer",
            targetId: row.id,
            metadata: {
              issuerId: row.id,
              revokedSessionCount,
              disabledKeyFingerprint: row.keyFingerprint,
            },
          });
          return disabled;
        },
        { isolationLevel: "read committed" },
      );
      return reply.send(toIssuerResponse(issuer));
    },
  );

  /**
   * POST /integration/issuers/:issuerId/enable — re-admission gate (D3.4
   * :959-963): the key must have been ROTATED since the disable (current
   * fingerprint ≠ the frozen disabled fingerprint) and the operator must
   * confirm the current fingerprint via `expectedKeyFingerprint`; either
   * miss is a 409 that names the rotation, so a disabled issuer's key can
   * never be revived by re-enabling. Enabling is itself a NEW federated
   * commitment (D11.1 :1835-1837) and rides the admission.federated
   * ceiling guard like issuer creation.
   */
  fastify.post(
    "/integration/issuers/:issuerId/enable",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationIssuerManage),
      ],
      schema: {
        params: issuerParams,
        body: issuerEnableBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: issuerResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedBody = issuerEnableBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const parsedParams = issuerParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      // D11.1 :1835-1837: enabling a disabled issuer is a NEW federated
      // commitment — it re-arms the deployment's launch admission — so it
      // rides the same ceiling guard as issuer creation. Disabling and
      // rotating are not gated (R2 discipline).
      assertFederatedAdmissionCapability();
      const issuer = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const row = await lockIssuerRow(tx, ctx, parsedParams.data.issuerId);
          if (!row) {
            throw new NotFoundError("external issuer not found");
          }
          if (row.status !== "disabled") {
            throw new ConflictError("external issuer is not disabled");
          }
          const rotated =
            row.keyFingerprint !== row.disabledKeyFingerprint &&
            parsedBody.data.expectedKeyFingerprint === row.keyFingerprint;
          if (!rotated) {
            throw new ConflictError(
              "re-enabling requires a key rotation since the disable; rotate first and confirm the current key fingerprint",
            );
          }
          const enabled = await createExternalIssuerRepo(tx).enable(ctx, {
            issuerId: row.id,
            now: fastify.now(),
          });
          if (!enabled) {
            throw new ConflictError("external issuer is not disabled");
          }
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationIssuerEnable,
            targetType: "external_issuer",
            targetId: row.id,
            metadata: { issuerId: row.id },
          });
          return enabled;
        },
        { isolationLevel: "read committed" },
      );
      return reply.send(toIssuerResponse(issuer));
    },
  );

  /**
   * POST /integration/issuers/:issuerId/key-rotate — the permission-split
   * trust-root command (D3.4 :944-958, IntegrationIssuerKeyManage). Default
   * switches immediately: the outgoing key becomes untrusted in the same
   * transaction and no overlap window is kept (which also terminates an
   * open one). An explicit `overlapSeconds` (≤ 24h, schema-bounded) parks
   * the outgoing key in `previous_*` until `previous_key_expires_at`. The
   * algorithm is a stable attribute: changing it is refused while a window
   * is open (409) — clear the window first. The audit records the before/
   * after fingerprints and the window; never key material. Not
   * ceiling-gated (rotation is not a new commitment, D11.1 :1835-1837).
   */
  fastify.post(
    "/integration/issuers/:issuerId/key-rotate",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationIssuerKeyManage),
      ],
      schema: {
        params: issuerParams,
        body: issuerKeyRotateBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: issuerResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedBody = issuerKeyRotateBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const parsedParams = issuerParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const issuer = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const row = await lockIssuerRow(tx, ctx, parsedParams.data.issuerId);
          if (!row) {
            throw new NotFoundError("external issuer not found");
          }
          const algorithm = parsedBody.data.algorithm ?? row.algorithm;
          assertIssuerTrustRoot(
            algorithm,
            parsedBody.data.publicKey,
            parsedBody.data.keyFingerprint,
          );
          if (row.previousPublicKey !== null && algorithm !== row.algorithm) {
            throw new ConflictError(
              "terminate the overlap window before changing the issuer algorithm",
            );
          }
          const withWindow = parsedBody.data.overlapSeconds !== undefined;
          const rotated = await createExternalIssuerRepo(tx).rotateKey(ctx, {
            issuerId: row.id,
            algorithm,
            publicKey: parsedBody.data.publicKey,
            keyFingerprint: parsedBody.data.keyFingerprint,
            previousPublicKey: withWindow ? row.publicKey : null,
            previousKeyExpiresAt: withWindow
              ? new Date(
                  fastify.now().getTime() +
                    parsedBody.data.overlapSeconds! * 1_000,
                )
              : null,
            now: fastify.now(),
          });
          if (!rotated) {
            throw new NotFoundError("external issuer not found");
          }
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationIssuerKeyRotate,
            targetType: "external_issuer",
            targetId: row.id,
            metadata: {
              issuerId: row.id,
              previousKeyFingerprint: row.keyFingerprint,
              keyFingerprint: parsedBody.data.keyFingerprint,
              overlapSeconds: withWindow
                ? parsedBody.data.overlapSeconds!
                : null,
            },
          });
          return rotated;
        },
        { isolationLevel: "read committed" },
      );
      return reply.send(toIssuerResponse(issuer));
    },
  );

  /**
   * POST /integration/issuers/:issuerId/pull-key-rotate — the C5.8 Pull API
   * key command (D3.2 :886, D8.6): a fresh 256-bit token whose plaintext is
   * returned ONCE in this response (the admission-ticket convention) while
   * only its SHA-256 digest is stored. The digest swap IS the invalidation —
   * the previous key stops matching anything at commit time; its consuming
   * auth boundary is the Pull route. The audit row records the rotation
   * time and never the key or its digest (D12 :1942). Not ceiling-gated:
   * rotation is not a new commitment (D3.2 :912-915 R2 list). The issuer
   * row lock serializes concurrent rotations, so the one-time plaintext of
   * the loser is already superseded when its response arrives.
   */
  fastify.post(
    "/integration/issuers/:issuerId/pull-key-rotate",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationPullKeyManage),
      ],
      schema: {
        params: issuerParams,
        body: emptyBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: pullKeyRotateResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedParams = issuerParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const rotated = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const row = await lockIssuerRow(tx, ctx, parsedParams.data.issuerId);
          if (!row) {
            throw new NotFoundError("external issuer not found");
          }
          const apiKey = generateToken();
          await createExternalIssuerRepo(tx).updateProfile(ctx, {
            issuerId: row.id,
            resultApiKeyDigest: hashToken(apiKey),
            now: fastify.now(),
          });
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationPullKeyRotate,
            targetType: "external_issuer",
            targetId: row.id,
            metadata: {
              issuerId: row.id,
              rotatedAt: fastify.now().toISOString(),
            },
          });
          return { issuerId: row.id, apiKey };
        },
        { isolationLevel: "read committed" },
      );
      return reply.send(rotated);
    },
  );

  /**
   * GET /integration/deployment — the organization-level deployment
   * integration read surface: federation audience and the result signing
   * public key / algorithm / kid (D3.2 :896). Read only, no audit; the
   * signing field is null without the external-result configuration.
   */
  fastify.get(
    "/integration/deployment",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationIssuerManage),
      ],
      schema: {
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: deploymentResponseSchema,
        },
      },
    },
    async () => {
      return {
        federationAudience: getRuntimeConfig().federation.audience,
        resultSigning: resolveDeploymentResultSigning(),
      };
    },
  );

  /**
   * POST /integration/issuers/:issuerId/exam-bindings — bind an
   * external exam key to an exam. Lock order: exam row → issuer row
   * (D5.2 :1162-1164, D7 :1351) under READ COMMITTED, so the command
   * serializes against clearance and launch and re-judges the exam state
   * under the lock. A draft or roster-flagged exam is a 409 (:1172-1174).
   */
  fastify.post(
    "/integration/issuers/:issuerId/exam-bindings",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationExamBindingManage),
      ],
      schema: {
        params: issuerParams,
        body: createExamBindingBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          201: examBindingResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedBody = createExamBindingBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const parsedParams = issuerParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      // D3.2 :912-915: a new exam binding is a NEW federated commitment.
      assertFederatedAdmissionCapability();
      const binding = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const exam = (await createExamRepo(tx).findByIdForUpdate(
            ctx,
            parsedBody.data.examId,
          )) as Exam | null;
          if (!exam) {
            throw new NotFoundError("exam not found in this organization");
          }
          // D5.2 :1172-1174: the create allow-set is exactly
          // {published, open, closed} — draft is refused, and so are
          // canceled/archived exams and the roster-admission flag.
          const examAdmitsBinding =
            exam.status === "published" ||
            exam.status === "open" ||
            exam.status === "closed";
          if (!examAdmitsBinding || exam.controlFlags.requireRosterAdmission) {
            throw new ConflictError(
              "exam bindings require a published, open or closed exam without roster admission",
            );
          }
          const issuer = await lockIssuerRow(
            tx,
            ctx,
            parsedParams.data.issuerId,
          );
          if (!issuer) {
            throw new NotFoundError("external issuer not found");
          }
          const row = await createExternalExamBindingRepo(tx).create(ctx, {
            issuerId: parsedParams.data.issuerId,
            externalExamKey: parsedBody.data.externalExamKey,
            examId: parsedBody.data.examId,
            allowJitEnrollment: parsedBody.data.allowJitEnrollment ?? false,
            createdBy: ctx.actorId,
          });
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationExamBindingCreate,
            targetType: "external_exam_binding",
            targetId: row.id,
            metadata: {
              issuerId: row.issuerId,
              examId: row.examId,
              examBindingId: row.id,
              allowJitEnrollment: row.allowJitEnrollment,
            },
          });
          return row;
        },
        { isolationLevel: "read committed" },
      );
      return reply.code(201).send(toExamBindingResponse(binding));
    },
  );

  /**
   * PATCH /integration/exam-bindings/:bindingId — flip the exam-binding
   * level JIT enrollment flag; the audit carries the before/after values
   * (D3.2 :889). Lock order: exam row → issuer row → binding row.
   */
  fastify.patch(
    "/integration/exam-bindings/:bindingId",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationExamBindingManage),
      ],
      schema: {
        params: examBindingParams,
        body: updateExamBindingBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: examBindingResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedBody = updateExamBindingBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const parsedParams = examBindingParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      // 只读预读 (D7 :1336-1337) — OUTSIDE the transaction: the isolated
      // test pool (and a frugal production pool) cannot serve a fastify.db
      // query from inside a transaction that holds the only connection.
      const preRead = await createExternalExamBindingRepo(
        fastify.db,
      ).findByIdForUpdate(ctx, parsedParams.data.bindingId);
      if (!preRead) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      const binding = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const exam = (await createExamRepo(tx).findByIdForUpdate(
            ctx,
            preRead.examId,
          )) as Exam | null;
          if (!exam) {
            throw new NotFoundError("exam not found in this organization");
          }
          await lockIssuerRow(tx, ctx, preRead.issuerId);
          const locked = await createExternalExamBindingRepo(
            tx,
          ).findByIdForUpdate(ctx, parsedParams.data.bindingId);
          if (!locked) {
            throw new NotFoundError("external exam binding not found");
          }
          const row = await createExternalExamBindingRepo(
            tx,
          ).setAllowJitEnrollment(ctx, {
            examBindingId: parsedParams.data.bindingId,
            allowJitEnrollment: parsedBody.data.allowJitEnrollment,
            now: fastify.now(),
          });
          if (!row) {
            throw new NotFoundError("external exam binding not found");
          }
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationExamBindingUpdate,
            targetType: "external_exam_binding",
            targetId: row.id,
            metadata: {
              issuerId: row.issuerId,
              examId: row.examId,
              examBindingId: row.id,
              previousAllowJitEnrollment: locked.allowJitEnrollment,
              allowJitEnrollment: row.allowJitEnrollment,
            },
          });
          return row;
        },
        { isolationLevel: "read committed" },
      );
      return reply.send(toExamBindingResponse(binding));
    },
  );

  /**
   * DELETE /integration/exam-bindings/:bindingId — revoke the binding.
   * Stops future launches without retroactive effect on admitted sessions
   * (D5.2 :1175-1179); a second revoke is a 409. Lock order: exam row →
   * issuer row → binding row.
   */
  fastify.delete(
    "/integration/exam-bindings/:bindingId",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationExamBindingManage),
      ],
      schema: {
        params: examBindingParams,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: examBindingResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedParams = examBindingParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      // 只读预读 outside the transaction — see the update route.
      const preRead = await createExternalExamBindingRepo(
        fastify.db,
      ).findByIdForUpdate(ctx, parsedParams.data.bindingId);
      if (!preRead) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      const binding = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const exam = (await createExamRepo(tx).findByIdForUpdate(
            ctx,
            preRead.examId,
          )) as Exam | null;
          if (!exam) {
            throw new NotFoundError("exam not found in this organization");
          }
          await lockIssuerRow(tx, ctx, preRead.issuerId);
          const locked = await createExternalExamBindingRepo(
            tx,
          ).findByIdForUpdate(ctx, parsedParams.data.bindingId);
          if (!locked) {
            throw new NotFoundError("external exam binding not found");
          }
          const row = await createExternalExamBindingRepo(tx).revokeById(ctx, {
            examBindingId: parsedParams.data.bindingId,
            revokedBy: ctx.actorId,
            now: fastify.now(),
          });
          if (!row) {
            throw new ConflictError("external exam binding is already revoked");
          }
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationExamBindingRevoke,
            targetType: "external_exam_binding",
            targetId: row.id,
            metadata: {
              issuerId: row.issuerId,
              examId: row.examId,
              examBindingId: row.id,
            },
          });
          return row;
        },
        { isolationLevel: "read committed" },
      );
      return reply.send(toExamBindingResponse(binding));
    },
  );

  /**
   * POST /integration/candidates/provision — the E0 first step (D5.1
   * :1077-1092): an account-less federated profile (user_id NULL,
   * source='federated', fields={}) with its same-transaction audit. The
   * route-level rate limit bounds runaway scripts and hijacked sessions; it
   * is not an authorization mechanism.
   */
  fastify.post(
    "/integration/candidates/provision",
    {
      config: { rateLimit: { max: 30, timeWindow: 60 * 1_000 } },
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(
          Permission.IntegrationFederatedCandidateProvision,
        ),
      ],
      schema: {
        body: provisionBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          201: provisionResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsed = provisionBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const profile = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const row = await createCandidateRepo(tx).createUnboundProfile(ctx, {
            source: "federated",
            now: fastify.now(),
          });
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationCandidateProvision,
            targetType: "candidate_profile",
            targetId: row.id,
            metadata: { candidateProfileId: row.id, source: "federated" },
          });
          return row;
        },
        { isolationLevel: "read committed" },
      );
      return reply
        .code(201)
        .send({ candidateId: profile.id, source: "federated" as const });
    },
  );

  /**
   * POST /candidates/:id/external-identities — bind an external identity to
   * an EXISTING profile (never creates one, D5.1 :1080-1083). Lock order:
   * issuer row → target profile (:1349) under READ COMMITTED, so a binding
   * committed by a concurrent JIT launch while this command waited on the
   * issuer row resolves to the named EXTERNAL_IDENTITY_CONFLICT instead of
   * the raw unique-index rejection (D5.1 :1059-1060).
   */
  fastify.post(
    "/candidates/:id/external-identities",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.IntegrationIdentityBindingBind,
          "candidate",
          "id",
        ),
      ],
      schema: {
        params: uuidParams,
        body: bindBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          201: bindResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedBody = bindBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const parsedParams = uuidParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const profile = await createCandidateRepo(fastify.db).findById(
        ctx,
        parsedParams.data.id,
      );
      if (!profile) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      // A provisional target has no account and no roster row: the ONLY
      // verification basis is its consumed ticket (D5.1 :1104, D2.6).
      if (profile.source === "provisional") {
        if (!parsedBody.data.token) {
          throw new ValidationError(
            "binding a provisional profile requires the holder's consumed admission ticket",
          );
        }
        await assertConsumedAdmissionTicket(
          fastify.db,
          ctx,
          parsedBody.data.token,
          parsedParams.data.id,
        );
      }
      const binding = await executeInTransaction(
        fastify.db,
        async (tx) => {
          // The issuer id travels on the REQUEST: unknown/cross-org maps to
          // 404, never to the composite FK's 500 (D3.2 :921).
          const issuer = await lockIssuerRow(tx, ctx, parsedBody.data.issuerId);
          if (!issuer) {
            throw new NotFoundError("external issuer not found");
          }
          const lockedProfile = await createCandidateRepo(tx).findByIdForUpdate(
            ctx,
            parsedParams.data.id,
          );
          if (!lockedProfile) {
            throw new NotFoundError("candidate profile not found");
          }
          const bindingRepo = createExternalIdentityBindingRepo(tx);
          const bySubject = await bindingRepo.findActiveByIssuerAndSubject(
            ctx,
            parsedBody.data.issuerId,
            parsedBody.data.externalSubject,
          );
          if (bySubject) {
            throw bindingIdentityConflict();
          }
          const byProfile = await bindingRepo.findActiveByIssuerAndProfile(
            ctx,
            parsedBody.data.issuerId,
            parsedParams.data.id,
          );
          if (byProfile) {
            throw bindingIdentityConflict();
          }
          const row = await bindingRepo.create(ctx, {
            issuerId: parsedBody.data.issuerId,
            externalSubject: parsedBody.data.externalSubject,
            candidateProfileId: parsedParams.data.id,
            origin: "staff",
            createdBy: ctx.actorId,
          });
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationIdentityBindingBind,
            targetType: "external_identity_binding",
            targetId: row.id,
            metadata: {
              issuerId: row.issuerId,
              identityBindingId: row.id,
              candidateProfileId: row.candidateProfileId,
              basis: parsedBody.data.basis,
            },
          });
          return row;
        },
        { isolationLevel: "read committed" },
      );
      return reply
        .code(201)
        .send({ bindingId: binding.id, message: BIND_CONFIRMATION });
    },
  );

  /**
   * POST /candidates/:id/external-identities/:bindingId/unbind — revoke an
   * active binding. Lock order: issuer row → binding row; the profile is
   * never touched (:1350). Not retroactive (:1098).
   */
  fastify.post(
    "/candidates/:id/external-identities/:bindingId/unbind",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.IntegrationIdentityBindingUnbind,
          "candidate",
          "id",
        ),
      ],
      schema: {
        params: z.object({
          id: z.string().uuid(),
          bindingId: z.string().uuid(),
        }),
        body: unbindBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: unbindResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedParams = z
        .object({ id: z.string().uuid(), bindingId: z.string().uuid() })
        .safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const parsedBody = unbindBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      // 只读预读 outside the transaction — see the exam-binding update route.
      const preRead = await createExternalIdentityBindingRepo(
        fastify.db,
      ).findByIdForUpdate(ctx, parsedParams.data.bindingId);
      if (!preRead || preRead.candidateProfileId !== parsedParams.data.id) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      const binding = await executeInTransaction(
        fastify.db,
        async (tx) => {
          await lockIssuerRow(tx, ctx, preRead.issuerId);
          const locked = await createExternalIdentityBindingRepo(
            tx,
          ).findByIdForUpdate(ctx, parsedParams.data.bindingId);
          if (!locked || locked.candidateProfileId !== parsedParams.data.id) {
            throw new NotFoundError("external identity binding not found");
          }
          const revoked = await createExternalIdentityBindingRepo(
            tx,
          ).revokeById(ctx, {
            identityBindingId: parsedParams.data.bindingId,
            revokedBy: ctx.actorId,
            now: fastify.now(),
          });
          if (!revoked) {
            throw new ConflictError(
              "external identity binding is already revoked",
            );
          }
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationIdentityBindingUnbind,
            targetType: "external_identity_binding",
            targetId: revoked.id,
            metadata: {
              issuerId: revoked.issuerId,
              identityBindingId: revoked.id,
              candidateProfileId: revoked.candidateProfileId,
              basis: parsedBody.data.basis,
            },
          });
          return revoked;
        },
        { isolationLevel: "read committed" },
      );
      return reply.send({ bindingId: binding.id, status: "revoked" as const });
    },
  );

  /**
   * POST /candidates/:id/external-identities/rebind-requests — open the
   * two-step privileged correction (D5.1 :1107-1124). The request hangs on
   * the FROM candidate; the `to` candidate must pass the caller's
   * IntegrationIdentityBindingBind capability (:1119-1121) and resolve in
   * this organization. One pending request per binding (partial unique).
   */
  fastify.post(
    "/candidates/:id/external-identities/rebind-requests",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.IntegrationIdentityBindingRebindRequest,
          "candidate",
          "id",
        ),
      ],
      schema: {
        params: uuidParams,
        body: rebindRequestBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          201: rebindRequestResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedBody = rebindRequestBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const parsedParams = uuidParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const fromProfileId = parsedParams.data.id;
      if (parsedBody.data.toCandidateProfileId === fromProfileId) {
        throw new ValidationError(
          "rebind target must differ from the current candidate",
        );
      }
      // D5.1 :1119-1121: an operator with only the from-side rebind-request
      // capability must not widen the issuer's result-read authorization to
      // an arbitrary profile — the `to` candidate needs the bind capability.
      if (
        !ctx.capabilities.includes(Permission.IntegrationIdentityBindingBind)
      ) {
        throw new PermissionDeniedError(
          "rebind requests additionally require integration.identity_binding.bind on the target candidate",
        );
      }
      const binding = await createExternalIdentityBindingRepo(
        fastify.db,
      ).findByIdForUpdate(ctx, parsedBody.data.identityBindingId);
      if (!binding || binding.candidateProfileId !== fromProfileId) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      const requestId = await executeInTransaction(
        fastify.db,
        async (tx) => {
          await lockIssuerRow(tx, ctx, binding.issuerId);
          const locked = await createExternalIdentityBindingRepo(
            tx,
          ).findByIdForUpdate(ctx, parsedBody.data.identityBindingId);
          if (!locked || locked.candidateProfileId !== fromProfileId) {
            throw new NotFoundError("external identity binding not found");
          }
          if (locked.status !== "active") {
            throw new ConflictError("external identity binding is not active");
          }
          const toProfile = await createCandidateRepo(tx).findById(
            ctx,
            parsedBody.data.toCandidateProfileId,
          );
          if (!toProfile) {
            throw new NotFoundError("rebind target candidate not found");
          }
          const pending = await createExternalIdentityBindingRepo(
            tx,
          ).findPendingRebindRequestByBindingId(ctx, locked.id);
          if (pending) {
            throw new ConflictError("a pending rebind request already exists");
          }
          const row = await createExternalIdentityBindingRepo(
            tx,
          ).createRebindRequest(ctx, {
            identityBindingId: locked.id,
            fromCandidateProfileId: fromProfileId,
            toCandidateProfileId: parsedBody.data.toCandidateProfileId,
            requestedBy: ctx.actorId,
            requestedAt: fastify.now(),
          });
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationIdentityBindingRebindRequest,
            targetType: "external_identity_rebind_request",
            targetId: row.id,
            metadata: {
              requestId: row.id,
              requestedBy: row.requestedBy,
              fromCandidateProfileId: row.fromCandidateProfileId,
              toCandidateProfileId: row.toCandidateProfileId,
            },
          });
          return row.id;
        },
        { isolationLevel: "read committed" },
      );
      return reply.code(201).send({ requestId, status: "pending" as const });
    },
  );

  /**
   * POST /integration/identity-binding-rebind-requests/:requestId/approve —
   * the review half (D5.1 :1124-1141). The reviewer is the AUTHENTICATED
   * caller (D3.2 :901-903), must differ from `requested_by`, must hold the
   * `to` candidate's bind capability (:1119-1121), and must re-read the
   * binding UNDER THE LOCK: no longer active or no longer pointing at
   * `from` → 409 with the request row cancelled. A provisional `to` profile
   * requires the consumed ticket in the body; every mismatch is the same
   * 409 and leaves the request row untouched. Lock order: issuer row →
   * binding row → target/source profiles (:1352).
   */
  fastify.post(
    "/integration/identity-binding-rebind-requests/:requestId/approve",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(
          Permission.IntegrationIdentityBindingRebindApprove,
        ),
      ],
      schema: {
        params: rebindRequestParams,
        body: rebindApproveBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: rebindDoneResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedBody = rebindApproveBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const parsedParams = rebindRequestParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const pending = await createExternalIdentityBindingRepo(
        fastify.db,
      ).findRebindRequestById(ctx, parsedParams.data.requestId);
      if (!pending) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (pending.status !== "pending") {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }
      if (ctx.actorId === pending.requestedBy) {
        throw new PermissionDeniedError(
          "a rebind request may not be reviewed by its requester",
        );
      }
      if (
        !ctx.capabilities.includes(Permission.IntegrationIdentityBindingBind)
      ) {
        throw new PermissionDeniedError(
          "rebind review additionally requires integration.identity_binding.bind on the target candidate",
        );
      }
      const binding = await createExternalIdentityBindingRepo(
        fastify.db,
      ).findByIdForUpdate(ctx, pending.identityBindingId);
      if (!binding) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      type ReviewOutcome =
        | { kind: "approved" }
        | { kind: "bindingChanged" }
        | { kind: "expired" };
      const outcome = await executeInTransaction<ReviewOutcome>(
        fastify.db,
        async (tx) => {
          const bindingRepo = createExternalIdentityBindingRepo(tx);
          await lockIssuerRow(tx, ctx, binding.issuerId);
          const locked = await bindingRepo.findByIdForUpdate(
            ctx,
            pending.identityBindingId,
          );
          if (!locked) {
            throw new NotFoundError("external identity binding not found");
          }
          if (
            locked.status !== "active" ||
            locked.candidateProfileId !== pending.fromCandidateProfileId
          ) {
            // The request/review gap unbound or rebound the identity: 409,
            // the request row is cancelled, and the "current" candidate is
            // never rewritten to the requested one (D5.1 :1126-1129).
            await bindingRepo.cancelRebindRequest(ctx, {
              requestId: pending.id,
              now: fastify.now(),
            });
            return { kind: "bindingChanged" } as const;
          }
          if (pending.expiresAt.getTime() <= fastify.now().getTime()) {
            // Expired reviews are refused by this CAS; no background loop
            // exists (D5.1 :1137-1138).
            await bindingRepo.expireRebindRequest(ctx, {
              requestId: pending.id,
              now: fastify.now(),
            });
            return { kind: "expired" } as const;
          }
          const toProfile = await createCandidateRepo(tx).findByIdForUpdate(
            ctx,
            pending.toCandidateProfileId,
          );
          await createCandidateRepo(tx).findByIdForUpdate(
            ctx,
            pending.fromCandidateProfileId,
          );
          let credentialId: string | undefined;
          if (toProfile && toProfile.source === "provisional") {
            if (!parsedBody.data.token) {
              throw new ConflictError(
                "reviewing a rebind to a provisional profile requires the holder's consumed admission ticket",
              );
            }
            credentialId = await assertConsumedAdmissionTicket(
              tx,
              ctx,
              parsedBody.data.token,
              toProfile.id,
            );
          }
          // Revoke first, then insert: the subject-active partial unique is
          // evaluated per statement, so the old binding must already be
          // revoked inside this transaction.
          await bindingRepo.revokeById(ctx, {
            identityBindingId: locked.id,
            revokedBy: ctx.actorId,
            now: fastify.now(),
          });
          await bindingRepo.create(ctx, {
            issuerId: locked.issuerId,
            externalSubject: locked.externalSubject,
            candidateProfileId: pending.toCandidateProfileId,
            origin: "staff",
            createdBy: ctx.actorId,
          });
          const approved = await bindingRepo.approveRebindRequest(ctx, {
            requestId: pending.id,
            approvedBy: ctx.actorId,
            now: fastify.now(),
          });
          if (!approved) {
            throw new ConflictError("rebind request is no longer pending");
          }
          const rebindMetadata = {
            requestId: pending.id,
            requestedBy: pending.requestedBy,
            reviewerId: ctx.actorId,
            fromCandidateProfileId: pending.fromCandidateProfileId,
            toCandidateProfileId: pending.toCandidateProfileId,
            ...(credentialId !== undefined ? { credentialId } : {}),
          };
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationIdentityBindingRebind,
            // The rewrite's object is the CORRECTED binding — the row this
            // transaction revokes; its replacement follows from the same
            // subject under the same issuer.
            targetType: "external_identity_binding",
            targetId: locked.id,
            metadata: rebindMetadata,
          });
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationIdentityBindingRebindApprove,
            targetType: "external_identity_rebind_request",
            targetId: pending.id,
            metadata: rebindMetadata,
          });
          return { kind: "approved" } as const;
        },
        { isolationLevel: "read committed" },
      );
      if (outcome.kind !== "approved") {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }
      return reply.send({
        requestId: pending.id,
        status: "approved" as const,
      });
    },
  );

  /**
   * POST /integration/identity-binding-rebind-requests/:requestId/cancel —
   * the requester's own cancellation (D5.1 :1137-1138).
   */
  fastify.post(
    "/integration/identity-binding-rebind-requests/:requestId/cancel",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(
          Permission.IntegrationIdentityBindingRebindRequest,
        ),
      ],
      schema: {
        params: rebindRequestParams,
        body: rebindCancelBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: rebindDoneResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedParams = rebindRequestParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const pending = await createExternalIdentityBindingRepo(
        fastify.db,
      ).findRebindRequestById(ctx, parsedParams.data.requestId);
      if (!pending) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (ctx.actorId !== pending.requestedBy) {
        throw new PermissionDeniedError(
          "only the requester may cancel a rebind request",
        );
      }
      await executeInTransaction(
        fastify.db,
        async (tx) => {
          const cancelled = await createExternalIdentityBindingRepo(
            tx,
          ).cancelRebindRequest(ctx, {
            requestId: pending.id,
            now: fastify.now(),
          });
          if (!cancelled) {
            throw new ConflictError("rebind request is no longer pending");
          }
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationIdentityBindingRebindCancel,
            targetType: "external_identity_rebind_request",
            targetId: cancelled.id,
            metadata: {
              requestId: cancelled.id,
              requestedBy: cancelled.requestedBy,
              fromCandidateProfileId: cancelled.fromCandidateProfileId,
              toCandidateProfileId: cancelled.toCandidateProfileId,
            },
          });
        },
        { isolationLevel: "read committed" },
      );
      return reply.send({
        requestId: pending.id,
        status: "cancelled" as const,
      });
    },
  );

  /**
   * GET /integration/result-deliveries — the C5.8 delivery diagnostics read
   * face (D8.4 :1643-1644, D3.2 :895): the operator console lists this
   * organization's delivery rows, filterable by issuer and status, so dead
   * letters are visible for triage and requeue. The response is the
   * CONTROLLED projection — the immutable payload snapshot has no field
   * here. 只读无审计 (same discipline as the deployment info surface).
   */
  fastify.get(
    "/integration/result-deliveries",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationResultDeliveryView),
      ],
      schema: {
        querystring: resultDeliveryListQuerySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: deliveryListResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const query = request.query as typeof resultDeliveryListQuerySchema._type;
      const rows = await createExternalResultOutboxRepo(
        fastify.db,
      ).listDeliveries(ctx, {
        ...(query.issuerId !== undefined ? { issuerId: query.issuerId } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
      return rows.map(toDeliveryDiagnosticResponse);
    },
  );

  /**
   * POST /integration/result-deliveries/:deliveryId/requeue — the C5.8
   * dead-letter requeue (D8.4 :1645-1646, D12 :1949): the operator resets a
   * dead delivery to pending in the SAME transaction as its audit row; the
   * delivery charge (attemptCount) stands — requeue re-arms the row, it does
   * not reset the bounded-retry budget. Unknown and cross-organization
   * deliveries are 404 (D3.2 :921-923); a row that is not dead is a 409
   * state conflict.
   */
  fastify.post(
    "/integration/result-deliveries/:deliveryId/requeue",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.IntegrationResultDeliveryRequeue),
      ],
      schema: {
        params: deliveryParams,
        body: emptyBodySchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: requeueResponseSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const parsedParams = deliveryParams.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(buildErrorResponse(request.id, "VALIDATION_ERROR"));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const delivery = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const outcome = await createExternalResultOutboxRepo(
            fastify.db,
          ).requeueDead(tx, ctx, parsedParams.data.deliveryId);
          if (outcome.outcome === "missing") {
            throw new NotFoundError("external result delivery not found");
          }
          if (outcome.outcome === "conflict") {
            throw new ConflictError("only dead deliveries can be requeued");
          }
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.IntegrationResultDeliveryRequeue,
            targetType: "external_result_outbox",
            targetId: outcome.row.id,
            metadata: {
              deliveryId: outcome.row.id,
              issuerId: outcome.row.issuerId,
              attemptCount: outcome.row.attemptCount,
            },
          });
          return outcome.row;
        },
        { isolationLevel: "read committed" },
      );
      return reply.send({
        deliveryId: delivery.id,
        status: "pending" as const,
      });
    },
  );
};

export default integrationAdminRoutes;
