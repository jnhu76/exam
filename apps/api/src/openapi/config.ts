import { jsonSchemaTransform } from "fastify-type-provider-zod";

// P2.0-J1 — Runtime-first API contract.
//
// Route option schemas are authored as Zod (see routes/*.ts) and serve as the
// single source of truth for both runtime validation/serialization (via the
// validator/serializer compilers registered in zodProviderPlugin) and OpenAPI
// generation (via the `jsonSchemaTransform` below).
//
// Auth is HTTP-only cookie "auth-token" carrying a JWT.

/**
 * Cast `jsonSchemaTransform` from `fastify-type-provider-zod` so that
 * TypeScript can emit declarations without requiring the provider-internal
 * `Schema` type (which is not exported).
 */
const zodTransform = jsonSchemaTransform as (input: {
  schema: unknown;
  url: string;
}) => unknown;

/**
 * Wrap the stock zod transform: it replaces every response entry with the
 * converted body schema, which drops Fastify response-header declarations
 * from the route schema — while @fastify/swagger DOES render them (it reads
 * the `headers` key off each response entry, lib/spec/openapi/utils.js).
 * Re-attaching the declared headers keeps the route schema the single
 * authority for the wire contract (e.g. the Pull route's x-next-cursor).
 */
const transform = (input: { schema: unknown; url: string }): unknown => {
  const transformed = zodTransform(input) as {
    schema?: { response?: Record<string, Record<string, unknown>> };
  };
  const response = (
    input.schema as { response?: Record<string, unknown> } | null
  )?.response;
  if (response) {
    for (const [code, entry] of Object.entries(response)) {
      if (
        entry &&
        typeof entry === "object" &&
        "headers" in entry &&
        transformed.schema?.response?.[code] !== undefined
      ) {
        transformed.schema.response[code] = {
          ...transformed.schema.response[code],
          headers: (entry as { headers: Record<string, unknown> }).headers,
        };
      }
    }
  }
  return transformed;
};

/**
 * OpenAPI configuration object passed to `@fastify/swagger`.
 *
 * Defines the document metadata (title, version, description), the
 * cookie-based security scheme, and the Zod-to-JSON-Schema transform
 * that converts route-level Zod schemas into OpenAPI-compatible JSON
 * Schema.
 */
export const openApiConfig = {
  openapi: {
    openapi: "3.0.3",
    info: {
      title: "Exam Platform API",
      version: "1.0.0",
      description:
        "Configurable LAN/on-premise exam and assessment platform API",
    },
    components: {
      securitySchemes: {
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "auth-token",
          description: "HTTP-only session cookie set by POST /api/auth/login.",
        },
      },
    },
  },
  // Read Zod route schemas directly off route options and convert them to
  // OpenAPI/JSON-Schema.
  transform,
};
