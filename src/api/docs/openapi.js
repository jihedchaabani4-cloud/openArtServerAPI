/**
 * OpenAPI 3.1.0 Specification Compiler (`src/api/docs/openapi.js`)
 *
 * Compiles all co-located Zod v4 `v1OpenApiRoutes` exported from the 5 active
 * HTTP-facing Business Systems' `public/api.js` gateways into a deterministic,
 * cached OpenAPI 3.1.0 document (JSON Schema Draft 2020-12).
 *
 * Strictly complies with Rules R10, R14, R15, R17, R18:
 *   - Imports ONLY `#<system>/api` and `#shared`.
 *   - Zero Express, DB, Redis, or dormant Billing coupling.
 */
import crypto from "node:crypto";
import { z, envConfig } from "#shared";
import { v1OpenApiRoutes as identityRoutes } from "#identity/api";
import { v1OpenApiRoutes as workspaceRoutes } from "#workspace/api";
import { v1OpenApiRoutes as generationRoutes } from "#generation/api";
import { v1OpenApiRoutes as modelsRoutes } from "#models/api";
import { flowsOpenApiRoutes } from "../v1/flows/flowsOpenApiRoutes.js";

const JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

const OPENAPI_TAGS = [
  { name: "Auth", description: "Account signup, login, OAuth PKCE, session inspection, and logout." },
  { name: "Projects", description: "Workspace projects (with auto-provisioned `'default'` project support)." },
  { name: "Folders", description: "Hierarchical folders inside projects (max depth 3, max 50 per project)." },
  { name: "Trash", description: "Asset-only soft-delete Trash lifecycle (`assets.deleted_at`)." },
  { name: "Media", description: "Raw uploaded or generated binary media records (`image`, `video`, `audio`)." },
  { name: "Assets", description: "Versioned creative asset containers (`v1, v2, ...`) with explicit primary pin." },
  { name: "Characters", description: "Standalone characters with `sheet` and `detail` reference media." },
  { name: "Elements", description: "Standalone visual reference elements (flat max 6 images, explicit `is_cover`, Vision AI analyze)." },
  { name: "Generations", description: "Unified asynchronous AI generation, editing, upscaling, and character-sheet queue." },
  { name: "Models", description: "Public AI model catalog, Draft 2020-12 input JSON Schemas, and static credit estimates." },
  { name: "Flows", description: "Flow Engine node catalog and direct-run testing adapter over #flow-engine/tools." },
];

const STANDARD_ERROR_DESCRIPTIONS = {
  400: { description: "Validation error (`validation_error` / `invalid_parameter`).", type: "validation_error", code: "invalid_parameter" },
  401: { description: "Authentication required or invalid token (`authentication_error`).", type: "authentication_error", code: "invalid_token" },
  403: { description: "Forbidden (`authorization_error`).", type: "authorization_error", code: "forbidden" },
  404: { description: "Resource not found or not owned by caller (`not_found_error`).", type: "not_found_error", code: "resource_not_found" },
  409: { description: "Resource state conflict (`conflict_error`, e.g. `media_processing`, `media_in_use`, `default_project_protected`).", type: "conflict_error", code: "conflict" },
  413: { description: "Uploaded payload exceeds size limit (`validation_error`).", type: "validation_error", code: "payload_too_large" },
  422: { description: "Unprocessable request (e.g. `idempotency_key_reused_with_different_payload`).", type: "validation_error", code: "unprocessable_entity" },
  429: { description: "Rate limit exceeded (`rate_limit_error`; inspect `Retry-After`).", type: "rate_limit_error", code: "rate_limit_exceeded" },
  500: { description: "Unexpected server error (`internal_error`).", type: "internal_error", code: "internal_server_error" },
  502: { description: "Upstream provider failure (`upstream_error`).", type: "upstream_error", code: "provider_unavailable" },
  503: { description: "Service temporarily unavailable (`upstream_error`; retryable).", type: "upstream_error", code: "queue_dispatch_failed" },
};

const V1ErrorResponseSchema = z.object({
  error: z.object({
    type: z.enum([
      "authentication_error",
      "authorization_error",
      "not_found_error",
      "validation_error",
      "conflict_error",
      "rate_limit_error",
      "upstream_error",
      "internal_error",
    ]),
    code: z.string(),
    message: z.string(),
    param: z.string().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
    retryable: z.boolean(),
    request_id: z.string().nullable(),
  }),
});

/**
 * Converts a Zod v4 schema into an OpenAPI 3.1 (JSON Schema Draft 2020-12) object.
 * Strips top-level `$schema` so embedded schemas remain concise under the root dialect.
 */
export function zodToOpenApiSchema(zodSchema, { markFileBinary = false } = {}) {
  const raw = z.toJSONSchema(zodSchema, {
    target: "draft-2020-12",
    unrepresentable: "any",
    io: "input",
  });
  const cleaned = { ...raw };
  delete cleaned.$schema;

  if (markFileBinary && cleaned.properties && cleaned.properties.file) {
    cleaned.properties = {
      ...cleaned.properties,
      file: {
        ...cleaned.properties.file,
        type: "string",
        contentMediaType: "application/octet-stream",
        format: "binary",
      },
    };
  }
  return cleaned;
}

function buildParameters(route) {
  const parameters = [];

  if (route.params) {
    const schema = zodToOpenApiSchema(route.params);
    const props = schema.properties || {};
    for (const [name, propSchema] of Object.entries(props)) {
      const { description, ...rest } = propSchema;
      parameters.push({
        name,
        in: "path",
        required: true,
        ...(description ? { description } : {}),
        schema: rest,
      });
    }
  }

  if (route.query) {
    const schema = zodToOpenApiSchema(route.query);
    const props = schema.properties || {};
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
    for (const [name, propSchema] of Object.entries(props)) {
      const { description, ...rest } = propSchema;
      parameters.push({
        name,
        in: "query",
        required: requiredSet.has(name),
        ...(description ? { description } : {}),
        schema: rest,
      });
    }
  }

  if (route.idempotent === true) {
    parameters.push({
      name: "Idempotency-Key",
      in: "header",
      required: false,
      description:
        "Optional client-generated idempotency key (`^[A-Za-z0-9._:-]{1,255}$`). Replays identical `2xx` responses for 24 hours.",
      schema: {
        type: "string",
        pattern: "^[A-Za-z0-9._:-]{1,255}$",
        maxLength: 255,
      },
    });
  }

  return parameters;
}

function buildRequestBody(requestBody) {
  if (!requestBody) return undefined;
  const content = {};

  if (requestBody.json?.schema) {
    content["application/json"] = {
      schema: zodToOpenApiSchema(requestBody.json.schema),
      ...(requestBody.json.example !== undefined ? { example: requestBody.json.example } : {}),
    };
  }

  if (requestBody.multipart?.schema) {
    content["multipart/form-data"] = {
      schema: zodToOpenApiSchema(requestBody.multipart.schema, { markFileBinary: true }),
      ...(requestBody.multipart.example !== undefined ? { example: requestBody.multipart.example } : {}),
    };
  }

  return {
    required: Boolean(requestBody.required),
    ...(requestBody.description ? { description: requestBody.description } : {}),
    content,
  };
}

function buildResponses(route) {
  const responses = {};

  for (const [statusCode, def] of Object.entries(route.responses || {})) {
    const entry = {
      description: def.description || "Success",
      ...(def.headers ? { headers: def.headers } : {}),
    };

    if (def.schema) {
      entry.content = {
        "application/json": {
          schema: zodToOpenApiSchema(def.schema),
          ...(def.example !== undefined ? { example: def.example } : {}),
        },
      };
    }

    responses[String(statusCode)] = entry;
  }

  for (const statusCode of route.errors || []) {
    const codeKey = String(statusCode);
    if (responses[codeKey]) continue;
    const meta = STANDARD_ERROR_DESCRIPTIONS[statusCode] || {
      description: `HTTP ${statusCode} error.`,
      type: "internal_error",
      code: "error",
    };

    responses[codeKey] = {
      description: meta.description,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/V1ErrorResponse" },
          example: {
            error: {
              type: meta.type,
              code: meta.code,
              message: meta.description,
              retryable: statusCode === 429 || statusCode === 503,
              request_id: "req_0196f8c27a11",
            },
          },
        },
      },
    };
  }

  return responses;
}

function buildSecurity(authMode) {
  if (authMode === "none") return [];
  if (authMode === "optional") {
    return [{}, { BearerAuth: [] }, { SessionCookie: [] }];
  }
  return [{ BearerAuth: [] }, { SessionCookie: [] }];
}

/**
 * Returns the flat ordered list of all active `/v1/*` route contracts.
 */
export function getAllV1OpenApiRoutes() {
  return [
    ...identityRoutes,
    ...workspaceRoutes,
    ...generationRoutes,
    ...modelsRoutes,
    ...flowsOpenApiRoutes,
  ];
}

/**
 * Compiles the full OpenAPI 3.1.0 specification from all active Business Systems.
 */
export function buildOpenApiSpec({ serverUrl = null } = {}) {
  const routes = getAllV1OpenApiRoutes();
  const paths = {};
  const seenOperationIds = new Set();

  for (const route of routes) {
    const method = String(route.method || "").toLowerCase();
    const routePath = String(route.path || "");
    if (!method || !routePath) {
      throw new Error(`Invalid OpenAPI route contract: missing method or path (${JSON.stringify(route)})`);
    }
    if (!route.operationId) {
      throw new Error(`OpenAPI route ${method.toUpperCase()} ${routePath} is missing operationId`);
    }
    if (seenOperationIds.has(route.operationId)) {
      throw new Error(`Duplicate OpenAPI operationId "${route.operationId}"`);
    }
    seenOperationIds.add(route.operationId);

    if (!paths[routePath]) {
      paths[routePath] = {};
    }
    if (paths[routePath][method]) {
      throw new Error(`Duplicate OpenAPI route ${method.toUpperCase()} ${routePath}`);
    }

    const parameters = buildParameters(route);
    const requestBody = buildRequestBody(route.requestBody);

    paths[routePath][method] = {
      operationId: route.operationId,
      tags: route.tags || [],
      summary: route.summary || route.operationId,
      ...(route.description ? { description: route.description } : {}),
      security: buildSecurity(route.auth),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(requestBody ? { requestBody } : {}),
      responses: buildResponses(route),
    };
  }

  const defaultPort = envConfig.port || 3000;
  const servers = serverUrl
    ? [{ url: serverUrl, description: "Configured server" }]
    : [{ url: `http://localhost:${defaultPort}`, description: "Local development server" }];

  return {
    openapi: "3.1.0",
    jsonSchemaDialect: JSON_SCHEMA_DIALECT,
    info: {
      title: "apiOpenArt v1 — Headless AI & Media Platform API",
      version: envConfig.apiVersion || "2026-12-01",
      description:
        "Standalone, UI-agnostic Headless AI & Media API (`/v1/*`). All responses use strict `snake_case` and disjoint envelopes: `{ data, meta? }` on `2xx` and `{ error }` on `4xx`/`5xx`. System 3 (`billing`) is dormant per ADR-0018.",
    },
    servers,
    tags: OPENAPI_TAGS,
    paths,
    components: {
      securitySchemes: {
        BearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT",
          description: "Supabase JWT access token passed as `Authorization: Bearer <token>` (takes precedence over cookies).",
        },
        SessionCookie: {
          type: "apiKey",
          in: "cookie",
          name: "access_token",
          description: "HTTP-only session cookie set by `POST /v1/auth/login` or OAuth callback.",
        },
      },
      schemas: {
        V1ErrorResponse: zodToOpenApiSchema(V1ErrorResponseSchema),
      },
    },
  };
}

let _cached = null;

/**
 * Returns the cached compiled OpenAPI 3.1.0 spec + serialized JSON + deterministic weak ETag.
 */
export function getCachedOpenApiSpec() {
  if (!_cached) {
    const spec = buildOpenApiSpec();
    const json = JSON.stringify(spec, null, 2);
    const digest = crypto.createHash("sha256").update(json).digest("base64url").slice(0, 22);
    _cached = {
      spec,
      json,
      etag: `W/"${digest}"`,
    };
  }
  return _cached;
}

export function resetOpenApiSpecCacheForTest() {
  _cached = null;
}

export default buildOpenApiSpec;
