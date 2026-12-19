/**
 * System 4: Media & Storage — Characters Peer Module OpenAPI 3.1 Route Contracts (`/v1/characters`)
 *
 * Strictly isolated to the `characters` peer module (Rule R10).
 */
import { z } from "#shared";

const UuidSchema = z.string().uuid();
const ProjectIdRefSchema = z.union([z.literal("default"), UuidSchema]);

const PaginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

const CharacterProfileSchema = z.object({
  archetype: z.string().max(200).nullable().optional(),
  gender: z.string().max(100).nullable().optional(),
  style: z.string().max(200).nullable().optional(),
  traits: z.record(z.string(), z.unknown()).optional(),
  keywords: z.array(z.string().min(1).max(100)).max(50).optional(),
  guidelines: z.array(z.string().min(1).max(1000)).max(50).optional(),
});

const CharacterMediaItemSchema = z.object({
  media_id: UuidSchema.nullable(),
  role: z.enum(["sheet", "detail"]),
  url: z.string().url().nullable(),
  status: z.enum(["processing", "success", "failed"]),
  media_type: z.enum(["image", "video", "audio"]),
  mime_type: z.string().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  created_at: z.string().datetime().nullable(),
});

const CharacterDtoSchema = z.object({
  id: UuidSchema,
  project_id: UuidSchema.nullable(),
  name: z.string(),
  description: z.string().nullable(),
  favorited: z.boolean(),
  profile: CharacterProfileSchema,
  sheet_media_id: UuidSchema.nullable(),
  sheet_media_url: z.string().url().nullable(),
  media: z.array(CharacterMediaItemSchema),
  created_at: z.string().datetime().nullable(),
  updated_at: z.string().datetime().nullable(),
});

export const charactersOpenApiRoutes = [
  {
    method: "get",
    path: "/v1/characters",
    operationId: "listCharacters",
    tags: ["Characters"],
    summary: "List characters",
    description: "Returns cursor-paginated standalone Characters owned by the user.",
    auth: "required",
    query: z.object({
      project_id: ProjectIdRefSchema.optional().describe("Project UUID or `'default'`. Omit for user-wide."),
      favorited: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).default(20).optional(),
      cursor: z.string().optional(),
    }),
    responses: {
      200: {
        description: "Paginated character list.",
        schema: z.object({
          data: z.array(CharacterDtoSchema),
          meta: PaginationMetaSchema,
        }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "post",
    path: "/v1/characters",
    operationId: "createCharacter",
    tags: ["Characters"],
    summary: "Create a character",
    description:
      "Pure synchronous CRUD for creating a standalone Character with an optional initial sheet image (`file`, `sheet_media_id`, `source_url`, or `base64`). To generate a 3-view AI character sheet asynchronously, call `POST /v1/generations` with `operation: \"character_sheet\"`.",
    auth: "required",
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          name: z.string().min(1).max(200),
          description: z.string().max(5000).nullable().optional(),
          project_id: ProjectIdRefSchema.nullable().optional(),
          favorited: z.boolean().optional(),
          profile: CharacterProfileSchema.nullable().optional(),
          sheet_media_id: UuidSchema.nullable().optional(),
          source_url: z.string().url().nullable().optional(),
          base64: z.string().nullable().optional(),
        }),
        example: {
          name: "Aria Vance",
          description: "Cyberpunk reconnaissance scout with amber visor",
          project_id: "default",
          profile: {
            archetype: "scout",
            style: "cinematic photorealism",
            keywords: ["cyberpunk", "visor", "leather jacket"],
          },
        },
      },
      multipart: {
        schema: z.object({
          file: z.string().optional().describe("Optional binary sheet image upload."),
          name: z.string(),
          description: z.string().optional(),
          project_id: ProjectIdRefSchema.optional(),
          favorited: z.boolean().optional(),
          profile: z.string().optional().describe("Optional JSON-encoded profile object."),
        }),
      },
    },
    responses: {
      201: {
        description: "Character created.",
        schema: z.object({ data: CharacterDtoSchema }),
      },
    },
    errors: [400, 401, 404, 413, 429],
  },
  {
    method: "get",
    path: "/v1/characters/{id}",
    operationId: "getCharacter",
    tags: ["Characters"],
    summary: "Get a character",
    description: "Retrieves a single owned Character with its derived `sheet_media_id` and `media[]` (`role: 'sheet' | 'detail'`).",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Character UUID."),
    }),
    responses: {
      200: {
        description: "Hydrated character.",
        schema: z.object({ data: CharacterDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "patch",
    path: "/v1/characters/{id}",
    operationId: "updateCharacter",
    tags: ["Characters"],
    summary: "Update a character",
    description: "Updates name, description, favorite state, or structured profile attributes on an owned Character.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Character UUID."),
    }),
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          name: z.string().min(1).max(200).optional(),
          description: z.string().max(5000).nullable().optional(),
          favorited: z.boolean().optional(),
          profile: CharacterProfileSchema.optional(),
        }),
        example: {
          name: "Aria Vance (Updated)",
          favorited: true,
        },
      },
    },
    responses: {
      200: {
        description: "Updated character.",
        schema: z.object({ data: CharacterDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "delete",
    path: "/v1/characters/{id}",
    operationId: "deleteCharacter",
    tags: ["Characters"],
    summary: "Delete a character",
    description:
      "Permanently hard-deletes an owned Character and reaps any 3-table orphaned media. Returns `409 media_processing` if any attached media is still processing.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Character UUID."),
    }),
    responses: {
      200: {
        description: "Character deleted.",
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
    path: "/v1/characters/{id}/media",
    operationId: "addCharacterMedia",
    tags: ["Characters"],
    summary: "Attach sheet or detail media to a character",
    description:
      "Attaches a media item to a Character with `role: 'sheet' | 'detail'` (maximum 5 `detail` images). Provide exactly one of `file`, `media_id`, `source_url`, or `base64`.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Character UUID."),
    }),
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          role: z.enum(["sheet", "detail"]).default("detail"),
          media_id: UuidSchema.nullable().optional(),
          source_url: z.string().url().nullable().optional(),
          base64: z.string().nullable().optional(),
        }),
        example: {
          role: "detail",
          media_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      },
      multipart: {
        schema: z.object({
          file: z.string().describe("Binary image upload."),
          role: z.enum(["sheet", "detail"]).optional(),
        }),
      },
    },
    responses: {
      201: {
        description: "Character media attached.",
        schema: z.object({ data: CharacterMediaItemSchema }),
      },
    },
    errors: [400, 401, 404, 409, 413, 429],
  },
  {
    method: "delete",
    path: "/v1/characters/{id}/media/{media_id}",
    operationId: "removeCharacterMedia",
    tags: ["Characters"],
    summary: "Remove media from a character",
    description:
      "Unlinks a `sheet` or `detail` media item from a Character and reaps the underlying media if unreferenced across all 3 entity tables. Returns `409` if in-flight.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Character UUID."),
      media_id: UuidSchema.describe("Media UUID."),
    }),
    responses: {
      200: {
        description: "Character media removed.",
        schema: z.object({
          data: z.object({
            character_id: UuidSchema.optional(),
            media_id: UuidSchema,
            unlinked: z.boolean().optional(),
            media_reaped: z.boolean().optional(),
          }),
        }),
      },
    },
    errors: [400, 401, 404, 409],
  },
];

export default charactersOpenApiRoutes;
