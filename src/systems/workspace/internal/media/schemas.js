/**
 * System 4: Media & Storage — Media Peer Module OpenAPI 3.1 Route Contracts (`/v1/media`)
 *
 * Strictly isolated to the `media` peer module (Rule R10).
 */
import { z } from "#shared";

const UuidSchema = z.string().uuid();
const ProjectIdRefSchema = z.union([z.literal("default"), UuidSchema]);

const PaginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

const MediaDtoSchema = z.object({
  id: UuidSchema,
  project_id: UuidSchema.nullable(),
  url: z.string().url().nullable(),
  status: z.enum(["processing", "success", "failed"]),
  media_type: z.enum(["image", "video", "audio"]),
  mime_type: z.string().nullable(),
  file_size: z.number().int().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  aspect_ratio: z.string().nullable(),
  error_message: z.string().nullable(),
  metadata: z.object({
    duration_ms: z.number().nullable(),
    fps: z.number().nullable(),
    has_audio: z.boolean().nullable(),
    codec: z.string().nullable(),
    thumbnail_url: z.string().url().nullable(),
  }),
  created_at: z.string().datetime().nullable(),
});

export const mediaOpenApiRoutes = [
  {
    method: "get",
    path: "/v1/media",
    operationId: "listMedia",
    tags: ["Media"],
    summary: "List raw media records",
    description: "Returns cursor-paginated `Media` records owned by the user across projects or scoped to a single project.",
    auth: "required",
    query: z.object({
      project_id: ProjectIdRefSchema.optional().describe("Project UUID or `'default'`. Omit for user-wide."),
      media_type: z.enum(["image", "video", "audio"]).optional().describe("Filter by media type."),
      status: z.enum(["processing", "success", "failed"]).optional().describe("Filter by processing status."),
      limit: z.number().int().min(1).max(100).default(20).optional(),
      cursor: z.string().optional(),
    }),
    responses: {
      200: {
        description: "Paginated media list.",
        schema: z.object({
          data: z.array(MediaDtoSchema),
          meta: PaginationMetaSchema,
        }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "post",
    path: "/v1/media",
    operationId: "createMedia",
    tags: ["Media"],
    summary: "Upload a raw media file",
    description:
      "Uploads a pure `Media` file (image, video, or audio) via `multipart/form-data` (`file`) or JSON (`source_url` or `base64`). Does NOT create an implicit `Asset` container.",
    auth: "required",
    requestBody: {
      required: true,
      description: "Provide either a multipart `file` upload OR a JSON body with exactly one of `source_url` or `base64`.",
      json: {
        schema: z.object({
          source_url: z.string().url().optional().describe("Public HTTPS URL of the media to ingest."),
          base64: z.string().optional().describe("Base64 or data-URI encoded media payload."),
          project_id: ProjectIdRefSchema.nullable().optional().describe("Target project UUID or `'default'` (optional)."),
        }),
        example: {
          source_url: "https://images.example.com/studio-reference.png",
          project_id: "default",
        },
      },
      multipart: {
        schema: z.object({
          file: z.string().describe("Binary file upload (image/video/audio)."),
          project_id: ProjectIdRefSchema.optional().describe("Optional project UUID or `'default'`."),
        }),
      },
    },
    responses: {
      201: {
        description: "Media uploaded.",
        schema: z.object({ data: MediaDtoSchema }),
      },
    },
    errors: [400, 401, 404, 413, 429],
  },
  {
    method: "get",
    path: "/v1/media/{id}",
    operationId: "getMedia",
    tags: ["Media"],
    summary: "Get a media record",
    description: "Inspects a single owned `Media` primitive record.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Media UUID."),
    }),
    responses: {
      200: {
        description: "Media record.",
        schema: z.object({ data: MediaDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "delete",
    path: "/v1/media/{id}",
    operationId: "deleteMedia",
    tags: ["Media"],
    summary: "Delete an unreferenced media record",
    description:
      "Permanently deletes an unreferenced `Media` record and its cloud storage object. Returns `409 media_processing` if still in-flight, or `409 media_in_use` if still linked to any Asset, Character, or Element.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Media UUID."),
    }),
    responses: {
      200: {
        description: "Orphan media deleted.",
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
];

export default mediaOpenApiRoutes;
