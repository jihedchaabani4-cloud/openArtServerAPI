/**
 * System 4: Media & Storage — Elements Peer Module OpenAPI 3.1 Route Contracts (`/v1/elements`)
 *
 * Strictly isolated to the `elements` peer module (Rule R10).
 */
import { z } from "#shared";

const UuidSchema = z.string().uuid();
const ProjectIdRefSchema = z.union([z.literal("default"), UuidSchema]);

const PaginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

const ElementMediaItemSchema = z.object({
  media_id: UuidSchema.nullable(),
  is_cover: z.boolean(),
  url: z.string().url().nullable(),
  status: z.enum(["processing", "success", "failed"]),
  media_type: z.enum(["image", "video", "audio"]),
  mime_type: z.string().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  created_at: z.string().datetime().nullable(),
});

const ElementDtoSchema = z.object({
  id: UuidSchema,
  project_id: UuidSchema.nullable(),
  name: z.string(),
  description: z.string().nullable(),
  element_type: z.string(),
  guidelines: z.union([z.string(), z.array(z.string())]),
  favorited: z.boolean(),
  cover_media_id: UuidSchema.nullable(),
  cover_media_url: z.string().url().nullable(),
  media_count: z.number().int().min(0),
  max_media: z.number().int().min(1),
  media: z.array(ElementMediaItemSchema),
  created_at: z.string().datetime().nullable(),
});

export const elementsOpenApiRoutes = [
  {
    method: "get",
    path: "/v1/elements",
    operationId: "listElements",
    tags: ["Elements"],
    summary: "List elements",
    description: "Returns cursor-paginated standalone Elements owned by the user.",
    auth: "required",
    query: z.object({
      project_id: ProjectIdRefSchema.optional().describe("Project UUID or `'default'`. Omit for user-wide."),
      element_type: z.string().optional().describe("Filter by element type (e.g. `object`, `style`, `character`, `font`, `logo`)."),
      favorited: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).default(20).optional(),
      cursor: z.string().optional(),
    }),
    responses: {
      200: {
        description: "Paginated element list.",
        schema: z.object({
          data: z.array(ElementDtoSchema),
          meta: PaginationMetaSchema,
        }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "post",
    path: "/v1/elements",
    operationId: "createElement",
    tags: ["Elements"],
    summary: "Create an element",
    description:
      "Creates a standalone Element with up to 6 equal reference images (`media_ids`). Vision analysis is opt-in (`auto_analyze: false` by default).",
    auth: "required",
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          name: z.string().min(1).max(200),
          project_id: ProjectIdRefSchema.nullable().optional(),
          description: z.string().max(5000).nullable().optional(),
          element_type: z.string().min(1).max(100).default("object").optional(),
          guidelines: z.union([z.string().max(5000), z.array(z.string().min(1).max(1000)).max(50)]).nullable().optional(),
          favorited: z.boolean().optional(),
          media_ids: z.array(UuidSchema).max(6).optional(),
          auto_analyze: z.boolean().default(false).optional(),
        }),
        example: {
          name: "Plasma Lantern",
          project_id: "default",
          element_type: "object",
          description: "Floating glass lantern with warm cyan glow",
          auto_analyze: false,
        },
      },
    },
    responses: {
      201: {
        description: "Element created.",
        schema: z.object({ data: ElementDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "get",
    path: "/v1/elements/{id}",
    operationId: "getElement",
    tags: ["Elements"],
    summary: "Get an element",
    description: "Retrieves a single owned Element with its explicit `cover_media_id` and flat `media[]` array (max 6, zero `role`).",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Element UUID."),
    }),
    responses: {
      200: {
        description: "Hydrated element.",
        schema: z.object({ data: ElementDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "patch",
    path: "/v1/elements/{id}",
    operationId: "updateElement",
    tags: ["Elements"],
    summary: "Update an element",
    description:
      "Updates metadata, favorite toggle, and atomic `cover_media_id` selection or clear (`null`) on an owned Element.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Element UUID."),
    }),
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          name: z.string().min(1).max(200).optional(),
          description: z.string().max(5000).nullable().optional(),
          element_type: z.string().min(1).max(100).optional(),
          guidelines: z.union([z.string().max(5000), z.array(z.string().min(1).max(1000)).max(50)]).nullable().optional(),
          favorited: z.boolean().optional(),
          cover_media_id: UuidSchema.nullable().optional(),
        }),
        example: {
          name: "Plasma Lantern Mk II",
          favorited: true,
        },
      },
    },
    responses: {
      200: {
        description: "Updated element.",
        schema: z.object({ data: ElementDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "delete",
    path: "/v1/elements/{id}",
    operationId: "deleteElement",
    tags: ["Elements"],
    summary: "Delete an element",
    description:
      "Permanently hard-deletes an owned Element and reaps any 3-table orphaned media. Returns `409 media_processing` if any linked media is still processing.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Element UUID."),
    }),
    responses: {
      200: {
        description: "Element deleted.",
        schema: z.object({
          data: z.object({
            id: UuidSchema,
            deleted: z.literal(true),
          }),
        }),
      },
    },
    errors: [400, 401, 404, 409],
  },
  {
    method: "post",
    path: "/v1/elements/{id}/media",
    operationId: "addElementMedia",
    tags: ["Elements"],
    summary: "Attach reference media to an element",
    description:
      "Attaches a reference image to an Element (maximum 6 total). First attached image automatically claims `is_cover: true`. Provide exactly one of `file`, `media_id`, `source_url`, or `base64`.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Element UUID."),
    }),
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          media_id: UuidSchema.nullable().optional(),
          source_url: z.string().url().nullable().optional(),
          base64: z.string().nullable().optional(),
        }),
        example: {
          media_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      },
      multipart: {
        schema: z.object({
          file: z.string().describe("Binary image upload."),
        }),
      },
    },
    responses: {
      201: {
        description: "Element media attached.",
        schema: z.object({ data: ElementMediaItemSchema }),
      },
    },
    errors: [400, 401, 404, 409, 413, 429],
  },
  {
    method: "delete",
    path: "/v1/elements/{id}/media/{media_id}",
    operationId: "removeElementMedia",
    tags: ["Elements"],
    summary: "Remove media from an element",
    description:
      "Unlinks a media item from an Element and reaps the underlying media if unreferenced across all 3 entity tables. Removing the cover image leaves `cover_media_id: null` (zero auto-promotion).",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Element UUID."),
      media_id: UuidSchema.describe("Media UUID."),
    }),
    responses: {
      200: {
        description: "Element media removed.",
        schema: z.object({
          data: z.object({
            element_id: UuidSchema.optional(),
            media_id: UuidSchema,
            unlinked: z.boolean().optional(),
            was_cover: z.boolean().optional(),
            media_reaped: z.boolean().optional(),
          }),
        }),
      },
    },
    errors: [400, 401, 404, 409],
  },
  {
    method: "post",
    path: "/v1/elements/{id}/analyze",
    operationId: "analyzeElement",
    tags: ["Elements"],
    summary: "Analyze element images with Vision AI",
    description:
      "Runs synchronous Vision LLM analysis over the Element's attached reference images to populate visual description and prompt guidelines.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Element UUID."),
    }),
    requestBody: {
      required: false,
      json: {
        schema: z.object({
          element_type: z.string().min(1).max(100).optional().describe("Optional override for element category during analysis."),
        }),
        example: { element_type: "object" },
      },
    },
    responses: {
      200: {
        description: "Analysis completed and persisted on the Element.",
        schema: z.object({ data: ElementDtoSchema }),
      },
    },
    errors: [400, 401, 404, 429, 502],
  },
];

export default elementsOpenApiRoutes;
