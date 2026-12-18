/**
 * System 2: Models Management — OpenAPI 3.1 Route Contracts (`/v1/models`)
 *
 * Pure Zod v4 contract definitions co-located with Models system.
 * Re-exported via `#models/api` as `v1OpenApiRoutes`.
 */
import { z } from "#shared";
import { ALLOWED_MODEL_TASKS } from "../registry/modelRegistry.js";

const PaginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

const ModelPricingDtoSchema = z.object({
  currency: z.string(),
  default_credits: z.number().nullable(),
  fixed_credits: z.number().optional(),
  table: z.record(z.string(), z.unknown()).optional(),
});

const ModelDtoSchema = z.object({
  key: z.string(),
  display_name: z.string(),
  description: z.string(),
  modality: z.enum(["image", "video", "audio"]).nullable(),
  modalities: z.object({
    input: z.array(z.string()),
    output: z.array(z.string()),
  }),
  operations: z.array(z.string()),
  tags: z.array(z.string()),
  status: z.enum(["active", "beta", "deprecated"]),
  replaced_by: z.string().nullable(),
  pricing: ModelPricingDtoSchema,
  capabilities: z.record(z.string(), z.unknown()),
  required_inputs: z.array(z.string()),
  version: z.string(),
  schema_url: z.string(),
  estimate_url: z.string(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  rules: z.array(z.record(z.string(), z.unknown())).optional(),
});

export const v1OpenApiRoutes = [
  {
    method: "get",
    path: "/v1/models",
    operationId: "listModels",
    tags: ["Models"],
    summary: "List public AI models",
    description:
      "Discovers public AI models with 3-axis filters (`modality`, `input_modality`, `operation`, `tag`, `status`, `q`) and keyset pagination. Emits `Cache-Control: public, max-age=300` and weak `ETag` (`304 Not Modified` on `If-None-Match`).",
    auth: "none",
    query: z.object({
      modality: z.enum(["image", "video", "audio"]).optional().describe("Output modality filter."),
      input_modality: z.enum(["text", "image", "video", "audio"]).optional().describe("Required/supported input modality filter."),
      operation: z.enum([...ALLOWED_MODEL_TASKS]).optional().describe("Supported operation/task filter."),
      tag: z.string().min(1).max(64).optional().describe("Tag/badge filter (e.g. `featured`, `fast`)."),
      status: z.enum(["active", "beta", "deprecated", "all"]).default("active").optional(),
      q: z.string().max(200).optional().describe("Free-text search over model key, display name, and description."),
      limit: z.number().int().min(1).max(100).default(50).optional(),
      cursor: z.string().optional(),
    }),
    responses: {
      200: {
        description: "Paginated public model catalog.",
        headers: {
          "Cache-Control": { description: "`public, max-age=300`", schema: { type: "string" } },
          ETag: { description: "Deterministic weak ETag for conditional requests.", schema: { type: "string" } },
        },
        schema: z.object({
          data: z.array(ModelDtoSchema),
          meta: PaginationMetaSchema,
        }),
      },
      304: { description: "Not Modified (ETag matched)." },
    },
    errors: [400],
  },
  {
    method: "get",
    path: "/v1/models/{key}",
    operationId: "getModelDetail",
    tags: ["Models"],
    summary: "Get model details",
    description:
      "Returns detailed capabilities, static credit pricing metadata, public parameters, and rules for a public model (or alias). Internal/system-only models return `404`.",
    auth: "none",
    params: z.object({
      key: z.string().min(1).max(128).describe("Canonical public model key or alias (e.g. `nano_banana_2_1`)."),
    }),
    responses: {
      200: {
        description: "Public model metadata.",
        headers: {
          "Cache-Control": { description: "`public, max-age=300`", schema: { type: "string" } },
          ETag: { description: "Deterministic weak ETag.", schema: { type: "string" } },
        },
        schema: z.object({ data: ModelDtoSchema }),
      },
      304: { description: "Not Modified." },
    },
    errors: [404],
  },
  {
    method: "get",
    path: "/v1/models/{key}/schema",
    operationId: "getModelSchema",
    tags: ["Models"],
    summary: "Get model input JSON Schema (Draft 2020-12)",
    description:
      "Returns the machine-readable JSON Schema Draft 2020-12 contract describing every accepted input parameter, conditional rule, and allowed resource reference type for the model.",
    auth: "none",
    params: z.object({
      key: z.string().min(1).max(128).describe("Canonical public model key or alias."),
    }),
    responses: {
      200: {
        description: "JSON Schema Draft 2020-12 input definition.",
        schema: z.object({
          data: z.object({
            model: z.string(),
            version: z.string(),
            input_schema: z.record(z.string(), z.unknown()),
          }),
        }),
      },
      304: { description: "Not Modified." },
    },
    errors: [404],
  },
  {
    method: "post",
    path: "/v1/models/{key}/estimate",
    operationId: "estimateModelPrice",
    tags: ["Models"],
    summary: "Estimate static model credit cost",
    description:
      "Validates model input parameters and computes the deterministic static credit estimate for the given configuration.",
    auth: "none",
    params: z.object({
      key: z.string().min(1).max(128).describe("Canonical public model key or alias."),
    }),
    requestBody: {
      required: false,
      json: {
        schema: z.object({
          input: z.record(z.string(), z.unknown()).default({}),
        }),
        example: {
          input: {
            resolution: "2k",
            aspect_ratio: "16:9",
          },
        },
      },
    },
    responses: {
      200: {
        description: "Static credit estimate and normalized input.",
        schema: z.object({
          data: z.object({
            model: z.string(),
            credits: z.number(),
            currency: z.string(),
            pricing_version: z.string(),
            manifest_version: z.string(),
            normalized_input: z.record(z.string(), z.unknown()),
          }),
        }),
      },
    },
    errors: [400, 404],
  },
];

export default v1OpenApiRoutes;
