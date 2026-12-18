/**
 * System 1: Generation — OpenAPI 3.1 Route Contracts (`/v1/generations`)
 *
 * Pure Zod v4 contract definitions co-located with Generation system.
 * Re-exported via `#generation/api` as `v1OpenApiRoutes`.
 */
import { z } from "#shared";
import {
  GENERATION_OPERATIONS,
  GENERATION_STATUSES,
  GENERATION_MODALITIES,
  ALLOWED_WEBHOOK_EVENTS,
} from "../services/GenerationV1Service.js";

const UuidSchema = z.string().uuid();
const ProjectIdRefSchema = z.union([z.literal("default"), UuidSchema]);

const PaginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

const GenerationOutputSchema = z.object({
  media_id: UuidSchema,
  asset_id: UuidSchema.nullable(),
  url: z.string().url().nullable(),
  media_type: z.enum(["image", "video", "audio"]),
  mime_type: z.string().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  aspect_ratio: z.string().nullable(),
  file_size: z.number().int().nullable(),
  version_number: z.number().int().nullable(),
  duration_ms: z.number().nullable(),
  thumbnail_url: z.string().url().nullable(),
});

const GenerationTimingSchema = z.object({
  created_at: z.string().datetime().nullable(),
  started_at: z.string().datetime().nullable(),
  completed_at: z.string().datetime().nullable(),
  queue_ms: z.number().int().nullable(),
  execution_ms: z.number().int().nullable(),
  total_ms: z.number().int().nullable(),
});

const GenerationErrorInfoSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
});

const GenerationCreateResponseDtoSchema = z.object({
  id: UuidSchema,
  status: z.enum(GENERATION_STATUSES),
  model: z.string(),
  modality: z.enum(GENERATION_MODALITIES),
  operation: z.enum(GENERATION_OPERATIONS),
  asset_id: UuidSchema.nullable(),
  character_id: UuidSchema.optional(),
  media_id: UuidSchema.nullable(),
  project_id: UuidSchema,
  poll_url: z.string(),
  webhook_url: z.string().url().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  created_at: z.string().datetime(),
});

const GenerationInspectionDtoSchema = z.object({
  id: UuidSchema,
  status: z.enum(GENERATION_STATUSES),
  model: z.string(),
  modality: z.enum(GENERATION_MODALITIES),
  operation: z.enum(GENERATION_OPERATIONS),
  asset_id: UuidSchema.nullable(),
  character_id: UuidSchema.nullable().optional(),
  media_id: UuidSchema.nullable(),
  project_id: UuidSchema,
  outputs: z.array(GenerationOutputSchema),
  timing: GenerationTimingSchema,
  error: GenerationErrorInfoSchema.nullable(),
  webhook_url: z.string().url().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()),
});

export const v1OpenApiRoutes = [
  {
    method: "post",
    path: "/v1/generations",
    operationId: "createGeneration",
    tags: ["Generations"],
    summary: "Create an asynchronous generation",
    description:
      "Single canonical entry point for all asynchronous AI generation, image/video editing, upscaling, background removal, relighting, angle change, and `character_sheet` workflows. Returns `202 Accepted` with `Location: /v1/generations/{id}`. Supports 24h Redis `Idempotency-Key`.",
    auth: "required",
    idempotent: true,
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          model: z
            .string()
            .min(1)
            .max(128)
            .nullable()
            .optional()
            .describe("Public model key from `GET /v1/models` (optional for guided studio operations with locked models)."),
          operation: z
            .enum(GENERATION_OPERATIONS)
            .optional()
            .describe("Generation operation (`generate`, `edit`, `relight`, `angles`, `image_edit`, `remove_background`, `upscale`, `character_sheet`, etc.)."),
          input: z
            .record(z.string(), z.unknown())
            .default({})
            .optional()
            .describe("Model-specific input object validated against `GET /v1/models/{key}/schema`. Use resource IDs, never raw HTTP URLs."),
          characters: z.array(UuidSchema).default([]).optional().describe("Owned Character IDs referenced in the prompt."),
          elements: z.array(UuidSchema).default([]).optional().describe("Owned Element IDs referenced in the prompt."),
          references: z.array(UuidSchema).default([]).optional().describe("Owned Asset or Media IDs used as visual references."),
          asset_id: UuidSchema.nullable().optional().describe("Target owned Asset UUID for in-place `v2+` edits."),
          character_id: UuidSchema.nullable().optional().describe("Target owned Character UUID when `operation === 'character_sheet'`."),
          project_id: ProjectIdRefSchema.nullable().optional().describe("Optional project UUID or `'default'`."),
          folder_id: UuidSchema.nullable().optional().describe("Optional target folder UUID."),
          webhook_url: z.string().url().max(2048).nullable().optional().describe("Optional webhook callback URL."),
          webhook_events: z.array(z.enum(ALLOWED_WEBHOOK_EVENTS)).min(1).optional(),
          metadata: z.record(z.string(), z.unknown()).default({}).optional().describe("Caller-supplied opaque JSON metadata."),
        }),
        example: {
          model: "nano_banana_2_1",
          operation: "generate",
          input: {
            prompt: "Editorial studio portrait of an astronaut in soft golden rim lighting",
            aspect_ratio: "16:9",
            resolution: "1k",
          },
          project_id: "default",
          metadata: { scene: "opening" },
        },
      },
    },
    responses: {
      202: {
        description: "Generation accepted and queued for background worker execution.",
        headers: {
          Location: { description: "Canonical polling URL (`/v1/generations/{id}`).", schema: { type: "string" } },
          "Idempotency-Replayed": { description: "`true` when replayed from 24h idempotency cache.", schema: { type: "string" } },
        },
        schema: z.object({ data: GenerationCreateResponseDtoSchema }),
      },
    },
    errors: [400, 401, 404, 409, 422, 429, 503],
  },
  {
    method: "get",
    path: "/v1/generations",
    operationId: "listGenerations",
    tags: ["Generations"],
    summary: "List generations",
    description: "Returns cursor-paginated generation jobs owned by the user with optional filters.",
    auth: "required",
    query: z.object({
      project_id: ProjectIdRefSchema.optional(),
      asset_id: UuidSchema.optional(),
      status: z.enum(GENERATION_STATUSES).optional(),
      modality: z.enum(GENERATION_MODALITIES).optional(),
      model: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(20).optional(),
      cursor: z.string().optional(),
    }),
    responses: {
      200: {
        description: "Paginated generations list.",
        schema: z.object({
          data: z.array(GenerationInspectionDtoSchema),
          meta: PaginationMetaSchema,
        }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "get",
    path: "/v1/generations/{id}",
    operationId: "getGeneration",
    tags: ["Generations"],
    summary: "Poll a generation by ID",
    description:
      "Inspects the status, hydrated `outputs[]`, `timing`, and sanitized `error` of an owned generation. Emits `Cache-Control: no-store` and `Retry-After: 2` while `queued` or `processing`.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Generation UUID."),
    }),
    responses: {
      200: {
        description: "Generation status and outputs.",
        headers: {
          "Cache-Control": { description: "Always `no-store`.", schema: { type: "string" } },
          "Retry-After": { description: "Suggested polling delay (`2`) while in-flight.", schema: { type: "string" } },
        },
        schema: z.object({ data: GenerationInspectionDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "post",
    path: "/v1/generations/{id}/cancel",
    operationId: "cancelGeneration",
    tags: ["Generations"],
    summary: "Cancel a queued generation",
    description:
      "Atomically transitions a `queued` generation to `canceled`, removes the BullMQ job best-effort, and marks its placeholder media failed. Returns `409 generation_not_cancelable` if already `processing` or terminal.",
    auth: "required",
    idempotent: true,
    params: z.object({
      id: UuidSchema.describe("Generation UUID."),
    }),
    responses: {
      200: {
        description: "Generation canceled.",
        schema: z.object({ data: GenerationInspectionDtoSchema }),
      },
    },
    errors: [400, 401, 404, 409, 422],
  },
];

export default v1OpenApiRoutes;
