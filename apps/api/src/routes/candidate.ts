import { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import {
  CreateCandidateRequestSchema,
  CandidateImportRequestSchema,
  CandidateImportResultSchema,
  UpdateCandidateRequestSchema,
  candidateFieldValidationMessages,
  ErrorResponseSchema,
  getErrorMessage,
} from "@exam/contracts";
import { PaginationParamsSchema } from "@exam/contracts";
import { hashPassword } from "@exam/auth/password";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import type { CandidateListFilters } from "@exam/db/repository/candidateRepo";
import { createUserRepo } from "@exam/db/repository/userRepo";
import { createUserRoleAssignmentRepo } from "@exam/db/repository/userRoleAssignmentRepo";
import { createCandidateFieldRepo } from "@exam/db/repository/candidateFieldRepo";
import { createImportJobLogRepo } from "@exam/db/repository/importJobLogRepo";
import { acquireOrganizationAdvisoryLock } from "@exam/db/lock";
import { executeInTransaction } from "@exam/db/types";
import { Permission } from "@exam/authz";
import {
  CandidateIdentityConflictError,
  ConflictError,
  UserAlreadyExistsError,
  ValidationError,
  AuthzUnavailableError,
} from "@exam/domain";
import type { RequestContext } from "@exam/domain";
import {
  ensureTargetOrg,
  getRequestContext,
  resolveImportStatus,
} from "./helpers.js";
import { resolveTeacherCourseScope } from "./teacherScope.js";
import {
  recordAtomicHttpAudit,
  recordBestEffortAudit,
} from "../audit/auditWriter.js";
import {
  buildErrorResponse,
  buildValidationErrorResponse,
} from "../lib/errorResponse.js";
import { projectCandidateProfileDisplay } from "../lib/candidateDisplay.js";

/**
 * Validate candidate field values against configured candidate fields.
 *
 * Ensures exactly one unique (identity) field is configured, that all
 * required fields are present, and that field types match expectations.
 * Throws {@link ValidationError} on validation failure.
 */
function validateCandidateFields(
  configuredFields: Awaited<
    ReturnType<ReturnType<typeof createCandidateFieldRepo>["list"]>
  >,
  fields: Record<string, unknown>,
): void {
  if (configuredFields.length === 0) {
    return;
  }
  if (configuredFields.filter((field) => field.unique).length !== 1) {
    throw new ValidationError(
      "Exactly one candidate identity field is required",
      {
        fields: [
          {
            field: "fields",
            code: "IDENTITY_FIELD_CONFIGURATION",
            message: candidateFieldValidationMessages.configurationInvalid,
          },
        ],
      },
    );
  }
  for (const field of configuredFields) {
    const value = fields[field.name];
    if (
      field.required &&
      (value === undefined || value === null || value === "")
    ) {
      throw new ValidationError(`${field.label} is required`, {
        fields: [
          {
            field: `fields.${field.name}`,
            code: "REQUIRED",
            // Machine params per message contract D0.4/D0.7: the dynamic
            // fact (which configured field failed) is structural, the prose
            // in message is non-authoritative compatibility text.
            params: { label: field.label },
            message: candidateFieldValidationMessages.required(field.label),
          },
        ],
      });
    }
    if (
      value !== undefined &&
      value !== null &&
      field.fieldType === "number" &&
      typeof value !== "number"
    ) {
      throw new ValidationError(`${field.label} must be a number`, {
        fields: [
          {
            field: `fields.${field.name}`,
            code: "INVALID_TYPE",
            params: { label: field.label },
            message: candidateFieldValidationMessages.numberRequired(
              field.label,
            ),
          },
        ],
      });
    }
    if (
      value !== undefined &&
      value !== null &&
      field.fieldType !== "number" &&
      typeof value !== "string"
    ) {
      throw new ValidationError(`${field.label} must be text`, {
        fields: [
          {
            field: `fields.${field.name}`,
            code: "INVALID_TYPE",
            params: { label: field.label },
            message: candidateFieldValidationMessages.textRequired(field.label),
          },
        ],
      });
    }
  }
}

/**
 * Find an existing candidate whose unique (identity) field matches the given value.
 *
 * Returns the first matching candidate or null if no match is found.
 */
function findByIdentity(
  candidates: Awaited<
    ReturnType<ReturnType<typeof createCandidateRepo>["list"]>
  >,
  configuredFields: Awaited<
    ReturnType<ReturnType<typeof createCandidateFieldRepo>["list"]>
  >,
  fields: Record<string, unknown>,
) {
  const uniqueField = configuredFields.find((field) => field.unique);
  if (!uniqueField) return null;
  const value = fields[uniqueField.name];
  if (value === undefined || value === null || value === "") return null;
  return (
    candidates.find(
      (candidate) => candidate.fields[uniqueField.name] === value,
    ) ?? null
  );
}

/**
 * Resolve the existing candidate matching `fields`' identity value via the
 * targeted per-field lookup (candidateRepo.findByIdentityValue).
 *
 * INVARIANT: outcome-identical to the in-memory {@link findByIdentity} over
 * the same candidate set, including the empty-value early exits
 * (`undefined`/`null`/`""` never probe) — the jsonb value equality in the
 * query mirrors JS strict equality for JSON scalars ("42" ≠ 42, 42 = 42.0).
 * Non-scalar values never matched under the in-memory matcher (strict
 * equality across a serialization boundary) and are rejected by
 * validateCandidateFields before any probe.
 */
async function findIdentityMatch(
  candidateRepo: ReturnType<typeof createCandidateRepo>,
  ctx: RequestContext,
  configuredFields: Awaited<
    ReturnType<ReturnType<typeof createCandidateFieldRepo>["list"]>
  >,
  fields: Record<string, unknown>,
) {
  const uniqueField = configuredFields.find((field) => field.unique);
  if (!uniqueField) return null;
  const value = fields[uniqueField.name];
  if (value === undefined || value === null || value === "") return null;
  if (
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  ) {
    return null;
  }
  return candidateRepo.findByIdentityValue(ctx, uniqueField.name, value);
}

/** OpenAPI security scheme requiring cookie-based authentication. */
const cookieAuth = [{ cookieAuth: [] }] as const;

/** Zod schema for a single candidate item in list/detail responses. */
const candidateItemSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  // Nullable: a roster-source profile may exist before any account binding
  // (ADR-030 D2 / Q5-a). The account-source default list never emits null;
  // PATCH-by-id for an unbound profile does.
  userId: z.string().uuid().nullable(),
  fields: z.record(z.unknown()),
  name: z.string(),
  username: z.string(),
  isActive: z.boolean(),
  email: z.string().email().nullable(),
  createdAt: z.string(),
});

/** Zod schema for a paginated candidate list response. */
const candidateListResponseSchema = z.object({
  items: z.array(candidateItemSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  totalPages: z.number().int(),
});

/**
 * Candidate list query: the shared pagination defaults plus the OPTIONAL
 * `search` term (#785) — case-insensitive substring match over the candidate
 * user's name/username, executed in SQL before pagination and count.
 * The bound matches the longest searchable field (users.name, max 100 × 3
 * utf8 bytes headroom); no trim() here to avoid changing the matched value —
 * the repo trims internally.
 */
const CandidateListQuerySchema = PaginationParamsSchema.extend({
  search: z.string().max(200).optional(),
});

/** Zod schema for route params containing a UUID `id`. */
const idParamsSchema = z.object({ id: z.string().uuid() });

/**
 * Fastify plugin that registers candidate management routes.
 *
 * Provides list, create, update, and import endpoints for candidates.
 * Candidate writes require Admin; the read list follows CandidateView.
 */
const candidateRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get(
    "/candidates",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.CandidateView),
      ],
      schema: {
        querystring: CandidateListQuerySchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: { 200: candidateListResponseSchema },
      },
    },
    /**
     * GET /candidates — list candidates with pagination and an optional
     * server-side search over the candidate user's name/username (#785).
     *
     * Returns paginated candidate records enriched with user-level
     * name, username, and isActive status. Requires CandidateView.
     * Teacher actors see only candidates enrolled in exams under their
     * assigned courses (SQL-side EXISTS, before pagination — issue #286);
     * search composes into the same WHERE clause (#785).
     */
    async (request) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { page, pageSize, search } = CandidateListQuerySchema.parse(
        request.query,
      );
      const repo = createCandidateRepo(fastify.db);
      const userRepo = createUserRepo(fastify.db);
      const scope = await resolveTeacherCourseScope(fastify.db, ctx);
      const filters: CandidateListFilters = {};
      if (search) filters.search = search;
      if (scope) filters.courseIds = scope;
      const { items, total } = await repo.listFiltered(ctx, filters, {
        page,
        pageSize,
      });

      const itemsWithUsers = await Promise.all(
        items.map(async (c) => {
          // An unbound profile has no users row (ADR-030 D2). This surface
          // requires a user-backed identity, so a missing bound user fails
          // closed below instead of fabricating an empty identity.
          const user =
            c.userId === null ? null : await userRepo.findById(ctx, c.userId);
          // INVARIANT: a bound candidate_profiles.user_id is a tenant FK and
          // the user repo is org-scoped, so a null user here is tenant-graph
          // corruption. Fail closed — never fabricate an empty identity
          // (same contract as the recovery queue's RECOVERY_QUEUE_CANDIDATE_BROKEN).
          if (!user) {
            throw new AuthzUnavailableError(
              `CANDIDATE_USER_BROKEN: profile ${c.id} user ${c.userId}`,
            );
          }
          return {
            ...c,
            name: user.name,
            username: user.username,
            isActive: user.isActive,
            email: user.email,
            createdAt: c.createdAt.toISOString(),
            updatedAt: c.updatedAt.toISOString(),
          };
        }),
      );
      return {
        items: itemsWithUsers,
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      };
    },
  );

  fastify.post(
    "/candidates",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.CandidateCreate),
      ],
      schema: {
        body: CreateCandidateRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: { 201: candidateItemSchema, 409: ErrorResponseSchema },
      },
    },
    /**
     * POST /candidates — create a single candidate.
     *
     * Validates custom candidate fields, checks identity uniqueness,
     * creates a User record and associated CandidateProfile in a
     * transaction. Returns 409 on username or identity conflict.
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const data = CreateCandidateRequestSchema.parse(request.body);
      const passwordHash = await hashPassword(data.password);
      let candidate;
      let createdEmail: string | null;
      try {
        const created = await executeInTransaction(
          fastify.db,
          async (tx) => {
            // Field-config reads, validation and the identity probe must
            // observe org state serialized against concurrent candidate-field
            // mutations (they hold the same candidate-identity lock), so they
            // run INSIDE the locked transaction.
            await acquireOrganizationAdvisoryLock(
              tx,
              ctx.organizationId,
              "candidate-identity",
            );
            const configuredFields =
              await createCandidateFieldRepo(tx).list(ctx);
            validateCandidateFields(configuredFields, data.fields);
            const txCandidateRepo = createCandidateRepo(tx);
            if (
              await findIdentityMatch(
                txCandidateRepo,
                ctx,
                configuredFields,
                data.fields,
              )
            ) {
              throw new CandidateIdentityConflictError();
            }
            const txUserRepo = createUserRepo(tx);
            const user = await txUserRepo.createUnique(ctx, {
              username: data.username,
              passwordHash,
              name: data.name,
              role: "Candidate" as const,
              isActive: true,
              // Optional recipient email; contract normalizes + maps
              // blank to undefined, so we store null when absent.
              email: data.email ?? null,
            });
            // A candidate created here MUST get a primary active
            // Candidate assignment in the SAME transaction, or the union-of-assignments flip
            // would leave the new candidate with no authority row (locked out).
            await createUserRoleAssignmentRepo(tx).assignWithinTransaction(
              tx,
              ctx,
              {
                userId: user.id,
                role: "Candidate",
                isPrimary: true,
                isActive: true,
              },
            );
            const createdProfile = await txCandidateRepo.create(ctx, {
              userId: user.id,
              fields: data.fields,
            });
            await recordAtomicHttpAudit(tx, request, ctx, {
              action: "candidate.create",
              targetType: "candidate",
              targetId: createdProfile.id,
            });
            return { profile: createdProfile, email: user.email };
          },
          // "read committed" is load-bearing: the config reads and identity
          // probe must observe rows committed by the transaction whose lock
          // we just waited on (the REPEATABLE READ snapshot predates the lock
          // wait).
          { isolationLevel: "read committed" },
        );
        candidate = created.profile;
        createdEmail = created.email;
      } catch (err: unknown) {
        if (err instanceof UserAlreadyExistsError) {
          return reply
            .code(409)
            .send(buildErrorResponse(request.id, "USER_ALREADY_EXISTS"));
        }
        if (
          err &&
          typeof err === "object" &&
          (err as Record<string, unknown>).code === "23505"
        ) {
          const constraint = String(
            (err as Record<string, unknown>).constraint ?? "",
          );
          if (constraint === "candidate_profiles_org_user_unique") {
            return reply
              .code(409)
              .send(
                buildErrorResponse(request.id, "CANDIDATE_IDENTITY_CONFLICT"),
              );
          }
          return reply
            .code(409)
            .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
        }
        throw err;
      }
      return reply.code(201).send({
        ...candidate,
        name: data.name,
        username: data.username,
        isActive: true,
        email: createdEmail ?? null,
        createdAt: candidate.createdAt.toISOString(),
        updatedAt: candidate.updatedAt.toISOString(),
      });
    },
  );

  fastify.patch(
    "/candidates/:id",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.CandidateUpdate),
      ],
      schema: {
        params: idParamsSchema,
        body: UpdateCandidateRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: candidateItemSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * PATCH /candidates/:id — update an existing candidate's fields, name, or active status.
     *
     * When updating fields, validates them against configured candidate fields
     * and checks identity uniqueness against other candidates.
     *
     * An unbound roster profile has no account leg: its identity fields can be
     * corrected (live semantics), while name/isActive/email are account
     * attributes and are rejected explicitly (409) instead of being silently
     * dropped. The response always carries the account projection, with the
     * established placeholder when no account is bound.
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };
      const data = UpdateCandidateRequestSchema.parse(request.body);
      const candidateRepo = createCandidateRepo(fastify.db);
      const candidate = await candidateRepo.findById(ctx, id);
      if (!candidate) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (data.fields) {
        const configuredFields = await createCandidateFieldRepo(
          fastify.db,
        ).list(ctx);
        validateCandidateFields(configuredFields, data.fields);
        const duplicate = findByIdentity(
          await candidateRepo.list(ctx),
          configuredFields,
          data.fields,
        );
        if (duplicate && duplicate.id !== id) {
          throw new CandidateIdentityConflictError();
        }
      }
      // `email` is optional. Treat "field present in body" as an
      // explicit write (blank -> null clears it); "field absent" is a no-op.
      const emailProvided =
        request.body != null && "email" in (request.body as object);
      const boundUserId = candidate.userId;
      // An unbound roster profile has no account leg. Reject account-level
      // writes explicitly instead of silently dropping them; identity-field
      // corrections remain live-profile writes (EXSEM-015).
      if (
        boundUserId === null &&
        (data.name !== undefined ||
          data.isActive !== undefined ||
          emailProvided)
      ) {
        throw new ConflictError(
          "Candidate has no bound user account; name/isActive/email cannot be updated",
        );
      }
      const updated = await executeInTransaction(fastify.db, async (tx) => {
        const txCandidateRepo = createCandidateRepo(tx);
        const txUserRepo = createUserRepo(tx);
        const targetUser =
          boundUserId === null
            ? null
            : await txUserRepo.findById(ctx, boundUserId);
        const activeChanged =
          data.isActive !== undefined &&
          targetUser !== null &&
          data.isActive !== targetUser.isActive;
        if (data.fields) {
          await txCandidateRepo.update(ctx, id, { fields: data.fields });
        }
        if (
          (data.name !== undefined ||
            data.isActive !== undefined ||
            emailProvided) &&
          boundUserId !== null
        ) {
          await txUserRepo.update(ctx, boundUserId, {
            ...(data.name !== undefined ? { name: data.name } : {}),
            ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
            ...(emailProvided ? { email: data.email ?? null } : {}),
          });
        }
        const changed = await txCandidateRepo.findById(ctx, id);
        if (!changed) return null;
        if (activeChanged && boundUserId !== null) {
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: data.isActive ? "user.reactivated" : "user.disabled",
            targetType: "user",
            targetId: boundUserId,
          });
        }
        return changed;
      });
      if (!updated) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      const user =
        updated.userId === null
          ? null
          : await createUserRepo(fastify.db).findById(ctx, updated.userId);
      const changedFields = [
        ...(data.fields ? ["fields"] : []),
        ...(data.name !== undefined ? ["name"] : []),
        ...(emailProvided ? ["email"] : []),
      ];
      if (changedFields.length > 0) {
        recordBestEffortAudit(fastify, request, ctx, {
          action: "candidate.update",
          targetType: "candidate",
          targetId: id,
          metadata: { changedFields },
        });
      }
      // An UNBOUND profile is expected (ADR-030 D2 / ADR-031 D2.5) and
      // projects its frozen roster snapshot or the source-specific
      // placeholder, never the legacy "-".
      if (updated.userId === null) {
        const display = await projectCandidateProfileDisplay(
          fastify.db,
          ctx,
          updated,
        );
        return {
          ...updated,
          name: display.name,
          username: display.username,
          isActive: false,
          email: null,
          createdAt: updated.createdAt.toISOString(),
          updatedAt: updated.updatedAt.toISOString(),
        };
      }
      // A BOUND profile whose user link no longer resolves is tenant-graph
      // corruption (fail closed).
      if (!user) {
        throw new AuthzUnavailableError(
          `CANDIDATE_USER_BROKEN: profile ${updated.id} user ${updated.userId}`,
        );
      }
      return {
        ...updated,
        name: user.name,
        username: user.username,
        isActive: user.isActive,
        email: user.email,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    },
  );

  fastify.post(
    "/candidates/import",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.CandidateImport),
      ],
      config: {
        rateLimit: {
          max: 10,
          timeWindow: 60 * 1000,
        },
      },
      schema: {
        body: CandidateImportRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: CandidateImportResultSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    /**
     * POST /candidates/import — bulk import candidates from rows.
     *
     * Creates new candidates or updates existing ones (matched by identity
     * field or username). Returns a summary of created, updated, and errored rows.
     * Rate-limited to 10 requests per minute.
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const parsed = CandidateImportRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      const data = parsed.data;
      const userRepo = createUserRepo(fastify.db);
      const existingUsernames = new Set<string>();
      const userIdMap = new Map<string, string>();
      for (const user of await userRepo.list(ctx)) {
        existingUsernames.add(user.username);
        userIdMap.set(user.username, user.id);
      }

      let created = 0;
      let updated = 0;
      const errors: { row: number; code: string; message: string }[] = [];

      for (let i = 0; i < data.rows.length; i++) {
        try {
          const row = data.rows[i]!;
          const username = row.username;
          const password = row.password;
          const name = row.name;
          const fields = row.fields ?? {};

          if (!username || !name) {
            errors.push({
              row: i + 1,
              code: "MISSING_REQUIRED_FIELD",
              // i18n-copy-allow: wire-compat — non-authoritative import-row compatibility message persisted for logs; row code is the contract
              message: "缺少用户名或姓名",
            });
            continue;
          }

          // Hash BEFORE the locked transaction: argon2id is ~70ms of pure
          // CPU per row and touches no database state, so computing it
          // inside the per-row candidate-identity lock would serialize the
          // whole organization behind each digest. Same placement as the
          // single-create path above.
          const passwordHash = password ? await hashPassword(password) : null;

          // Per-row locked transaction: config reads, validation, identity
          // resolution and the write all observe org state serialized
          // against concurrent candidate-field mutations (they hold the
          // same candidate-identity lock). A failure in any step rolls back
          // THIS row only; other rows are unaffected. The catch below
          // records the row-level import error.
          const outcome = await executeInTransaction(
            fastify.db,
            async (tx) => {
              await acquireOrganizationAdvisoryLock(
                tx,
                ctx.organizationId,
                "candidate-identity",
              );
              const configuredFields =
                await createCandidateFieldRepo(tx).list(ctx);
              validateCandidateFields(configuredFields, fields);
              const txCandidateRepo = createCandidateRepo(tx);
              let existing = await findIdentityMatch(
                txCandidateRepo,
                ctx,
                configuredFields,
                fields,
              );
              if (!existing && existingUsernames.has(username)) {
                existing = await txCandidateRepo.findByUserId(
                  ctx,
                  userIdMap.get(username)!,
                );
              }
              if (existing) {
                await txCandidateRepo.update(ctx, existing.id, {
                  fields,
                });
                // ADR-030 D2: profile field updates follow live semantics; an
                // unbound profile has no user leg to update.
                if (existing.userId !== null) {
                  await createUserRepo(tx).update(ctx, existing.userId, {
                    name,
                  });
                }
                return { kind: "updated" as const, userId: existing.userId };
              }
              if (!passwordHash) {
                return { kind: "missing-password" as const };
              }
              const txUserRepo = createUserRepo(tx);
              const createdUser = await txUserRepo.createUnique(ctx, {
                username,
                passwordHash,
                name,
                role: "Candidate" as const,
                isActive: true,
              });
              await createUserRoleAssignmentRepo(tx).assignWithinTransaction(
                tx,
                ctx,
                {
                  userId: createdUser.id,
                  role: "Candidate",
                  isPrimary: true,
                  isActive: true,
                },
              );
              const createdCandidate = await txCandidateRepo.create(ctx, {
                userId: createdUser.id,
                fields,
              });
              await recordAtomicHttpAudit(tx, request, ctx, {
                action: "candidate.create",
                targetType: "candidate",
                targetId: createdCandidate.id,
              });
              return { kind: "created" as const, userId: createdUser.id };
            },
            // "read committed" is load-bearing: the config reads and identity
            // resolution must observe rows committed by the transaction
            // whose lock we just waited on (the REPEATABLE READ snapshot
            // predates the lock wait).
            { isolationLevel: "read committed" },
          );
          if (outcome.kind === "updated") {
            existingUsernames.add(username);
            if (outcome.userId !== null) {
              userIdMap.set(username, outcome.userId);
            }
            updated++;
            continue;
          }
          if (outcome.kind === "missing-password") {
            errors.push({
              row: i + 1,
              code: "MISSING_PASSWORD",
              // i18n-copy-allow: wire-compat — non-authoritative import-row compatibility message persisted for logs; row code is the contract
              message: "新增考生需要初始密码",
            });
            continue;
          }
          existingUsernames.add(username);
          userIdMap.set(username, outcome.userId);
          created++;
        } catch (err) {
          // INVARIANT (message contract D0.5, C6 F-12): only the explicitly
          // classified ValidationError may carry its prose into the row
          // error. Any unexpected internal exception (SQL, driver, trigger,
          // filesystem) is reduced to the canonical INTERNAL_ERROR
          // compatibility message — raw err.message must never reach
          // errors[], the response, or the persisted import log.
          errors.push({
            row: i + 1,
            code:
              err instanceof ValidationError
                ? "VALIDATION_ERROR"
                : "INTERNAL_ERROR",
            message:
              err instanceof ValidationError
                ? err.message
                : getErrorMessage("INTERNAL_ERROR"),
          });
        }
      }

      const candidateLogStatus = resolveImportStatus({
        errors: errors.length,
        affectedCount: created + updated,
      });
      let logId: string | undefined;
      try {
        const candidateLog = await createImportJobLogRepo(fastify.db).create(
          ctx,
          {
            type: "candidate",
            status: candidateLogStatus,
            total: data.rows.length,
            createdCount: created,
            updatedCount: updated,
            errors: errors.length,
            metadata: {},
            errorsDetail: errors.length > 0 ? errors : null,
          },
        );
        logId = candidateLog.id;
      } catch (logError) {
        fastify.log.error(
          { err: logError, type: "candidate", status: candidateLogStatus },
          "Failed to persist candidate import log; import result is unchanged",
        );
      }
      // INVARIANT: the audit targetId must name a real entity. When the
      // import-log write succeeded it names that row; when it failed no
      // import-log entity exists, so the target is the caller's
      // organization — never the HTTP request id.
      const auditTarget = logId
        ? { targetType: "candidate_import", targetId: logId }
        : { targetType: "organization", targetId: ctx.organizationId };
      recordBestEffortAudit(fastify, request, ctx, {
        action: "candidate.import",
        ...auditTarget,
        metadata: {
          total: data.rows.length,
          created,
          updated,
          errors: errors.length,
        },
      });
      return {
        total: data.rows.length,
        created,
        updated,
        errors,
        ...(logId ? { logId } : {}),
      };
    },
  );
};

export default candidateRoutes;
