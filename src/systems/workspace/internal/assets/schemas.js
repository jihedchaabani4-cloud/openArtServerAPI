/**
 * System 4: Media & Storage — Assets Peer Module OpenAPI 3.1 Route Contracts (`/v1/assets`)
 *
 * Strictly isolated to the `assets` peer module (Rule R10).
 */
import { z } from "#shared";

const UuidSchema = z.string().uuid();
const ProjectIdRefSchema = z.union([z.literal("default"), UuidSchema]);

const PaginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

const AssetVersionDtoSchema = z.object({
  media_id: UuidSchema.nullable(),
  version_number: z.number().int().nullable(),
  parent_media_id: UuidSchema.nullable(),
  role: z.enum(["original", "output", "edit"]),
  is_primary: z.boolean(),
  url: z.string().url().nullable(),
  status: z.enum(["processing", "success", "failed"]),
  media_type: z.enum(["image", "video", "audio"]),
  mime_type: z.string().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  aspect_ratio: z.string().nullable(),
  generation_config: z.record(z.string(), z.unknown()).nullable(),
  metadata: z.record(z.string(), z.unknown()),
  created_at: z.string().datetime().nullable(),
});

const AssetDtoSchema = z.object({
  id: UuidSchema,
  project_id: UuidSchema.nullable(),
  folder_id: UuidSchema.nullable(),
  name: z.string(),
  source_type: z.enum(["generation", "upload"]),
  source_asset_id: UuidSchema.nullable(),
  favorited: z.boolean(),
  primary_media_id: UuidSchema.nullable(),
  primary_media_url: z.string().url().nullable(),
  version_count: z.number().int().min(0),
  versions: z.array(AssetVersionDtoSchema).optional(),
  metadata: z.record(z.string(), z.unknown()),
  deleted_at: z.string().datetime().nullable(),
  created_at: z.string().datetime().nullable(),
});

export const assetsOpenApiRoutes = [
  {
    method: "get",
    path: "/v1/assets",
    operationId: "listAssets",
    tags: ["Assets"],
    summary: "List assets",
    description:
      "Lists active (non-trashed) versioned Asset containers with keyset pagination and optional filters (`project_id`, `folder_id`, `include_descendants`, `source_type`, `favorited`, `media_id`, `expand=versions`).",
    auth: "required",
    query: z.object({
      project_id: ProjectIdRefSchema.optional().describe("Project UUID or `'default'`. Omit for user-wide."),
      folder_id: z.union([z.literal("none"), UuidSchema]).optional().describe("Folder UUID or `'none'` for unfiled root assets."),
      include_descendants: z.boolean().optional().describe("Include assets in descendant folders when `folder_id` is set."),
      source_type: z.enum(["generation", "upload"]).optional(),
      favorited: z.boolean().optional(),
      media_id: UuidSchema.optional().describe("Filter to assets containing a specific `media_id`."),
      expand: z.literal("versions").optional().describe("Pass `versions` to embed full `versions[]` on each item."),
      limit: z.number().int().min(1).max(100).default(20).optional(),
      cursor: z.string().optional(),
    }),
    responses: {
      200: {
        description: "Paginated asset list.",
        schema: z.object({
          data: z.array(AssetDtoSchema),
          meta: PaginationMetaSchema,
        }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "post",
    path: "/v1/assets",
    operationId: "createAsset",
    tags: ["Assets"],
    summary: "Create an asset",
    description:
      "Creates a versioned Asset container with optional initial v1 media via multipart `file`, existing `media_id`, `source_url`, or `base64`. Provide at most one media source.",
    auth: "required",
    requestBody: {
      required: false,
      json: {
        schema: z.object({
          name: z.string().min(1).max(200).nullable().optional(),
          project_id: ProjectIdRefSchema.nullable().optional(),
          folder_id: UuidSchema.nullable().optional(),
          media_id: UuidSchema.nullable().optional(),
          source_url: z.string().url().optional(),
          base64: z.string().optional(),
          metadata: z.record(z.string(), z.unknown()).optional(),
        }),
        example: {
          name: "Hero Portrait",
          project_id: "default",
          source_url: "https://images.example.com/hero-v1.png",
          metadata: { campaign: "autumn" },
        },
      },
      multipart: {
        schema: z.object({
          file: z.string().optional().describe("Optional binary upload for v1."),
          name: z.string().optional(),
          project_id: ProjectIdRefSchema.optional(),
          folder_id: UuidSchema.optional(),
          metadata: z.string().optional().describe("Optional JSON-encoded metadata string."),
        }),
      },
    },
    responses: {
      201: {
        description: "Asset created.",
        schema: z.object({ data: AssetDtoSchema }),
      },
    },
    errors: [400, 401, 404, 413, 429],
  },
  {
    method: "get",
    path: "/v1/assets/{id}",
    operationId: "getAsset",
    tags: ["Assets"],
    summary: "Get an asset with full version history",
    description: "Retrieves a single owned Asset including its ordered `versions[]` array and pinned `primary_media_id`.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Asset UUID."),
    }),
    responses: {
      200: {
        description: "Hydrated asset.",
        schema: z.object({ data: AssetDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "patch",
    path: "/v1/assets/{id}",
    operationId: "updateAsset",
    tags: ["Assets"],
    summary: "Update an asset",
    description:
      "Consolidates asset rename (`name`), folder move/unfile (`folder_id: uuid | null`), favorite toggle (`favorited`), atomic primary version pin/clear (`primary_media_id: uuid | null`), and `metadata` patch.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Asset UUID."),
    }),
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          name: z.string().min(1).max(200).optional(),
          folder_id: UuidSchema.nullable().optional(),
          favorited: z.boolean().optional(),
          primary_media_id: UuidSchema.nullable().optional(),
          metadata: z.record(z.string(), z.unknown()).optional(),
        }),
        example: {
          name: "Hero Portrait (Final)",
          favorited: true,
        },
      },
    },
    responses: {
      200: {
        description: "Updated asset.",
        schema: z.object({ data: AssetDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "delete",
    path: "/v1/assets/{id}",
    operationId: "deleteAsset",
    tags: ["Assets"],
    summary: "Delete or trash an asset",
    description:
      "Moves the asset to Trash (`deleted_at` soft-delete) by default, or hard-deletes immediately when `permanent=true` (or when all versions failed). Returns `409 media_processing` if any version is in-flight.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Asset UUID."),
    }),
    query: z.object({
      permanent: z.boolean().default(false).optional().describe("Pass `true` to hard-delete immediately instead of moving to Trash."),
    }),
    responses: {
      200: {
        description: "Asset trashed or permanently deleted.",
        schema: z.object({
          data: z.object({
            id: UuidSchema,
            deleted: z.boolean().optional(),
            trashed: z.boolean().optional(),
            permanent: z.boolean().optional(),
            deleted_at: z.string().datetime().nullable().optional(),
          }),
        }),
      },
    },
    errors: [400, 401, 404, 409],
  },
  {
    method: "get",
    path: "/v1/assets/{id}/versions",
    operationId: "listAssetVersions",
    tags: ["Assets"],
    summary: "List asset versions",
    description: "Returns the ordered version history (`v1, v2, ...`) of an owned Asset.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Asset UUID."),
    }),
    responses: {
      200: {
        description: "Ordered asset versions.",
        schema: z.object({
          data: z.array(AssetVersionDtoSchema),
        }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "post",
    path: "/v1/assets/{id}/versions",
    operationId: "attachAssetVersion",
    tags: ["Assets"],
    summary: "Attach a new version to an asset",
    description:
      "Attaches a new version (`v2+`) to an owned Asset via multipart `file`, existing `media_id`, `source_url`, or `base64`. Provide exactly one source.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Asset UUID."),
    }),
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          media_id: UuidSchema.optional(),
          source_url: z.string().url().optional(),
          base64: z.string().optional(),
          role: z.enum(["original", "output", "edit"]).default("output").optional(),
          parent_media_id: UuidSchema.nullable().optional(),
          set_primary: z.boolean().default(true).optional(),
          metadata: z.record(z.string(), z.unknown()).optional(),
        }),
        example: {
          media_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          role: "edit",
          set_primary: true,
        },
      },
      multipart: {
        schema: z.object({
          file: z.string().describe("Binary media file for the new version."),
          role: z.enum(["original", "output", "edit"]).optional(),
          parent_media_id: UuidSchema.optional(),
          set_primary: z.boolean().optional(),
          metadata: z.string().optional(),
        }),
      },
    },
    responses: {
      201: {
        description: "Version attached.",
        schema: z.object({ data: AssetVersionDtoSchema }),
      },
    },
    errors: [400, 401, 404, 413, 429],
  },
  {
    method: "delete",
    path: "/v1/assets/{id}/versions/{media_id}",
    operationId: "deleteAssetVersion",
    tags: ["Assets"],
    summary: "Remove a version from an asset",
    description:
      "Unlinks a version from the asset and reaps the underlying `Media` row + storage blob if unreferenced across all 3 entity tables. Never auto-promotes another version as primary; deletes the container if zero versions remain.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Asset UUID."),
      media_id: UuidSchema.describe("Version Media UUID."),
    }),
    responses: {
      200: {
        description: "Version removed.",
        schema: z.object({
          data: z.object({
            asset_id: UuidSchema,
            media_id: UuidSchema,
            unlinked: z.literal(true),
            was_primary: z.boolean(),
            media_reaped: z.boolean(),
            asset_deleted: z.boolean(),
          }),
        }),
      },
    },
    errors: [400, 401, 404, 409],
  },
  {
    method: "post",
    path: "/v1/assets/{id}/versions/{media_id}/detach",
    operationId: "detachAssetVersion",
    tags: ["Assets"],
    summary: "Detach a version into a new standalone asset",
    description:
      "Promotes an existing completed version into a brand-new standalone Asset container before unlinking it from the source asset (zero orphan window). Returns `409` if in-flight.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Source Asset UUID."),
      media_id: UuidSchema.describe("Version Media UUID to detach."),
    }),
    requestBody: {
      required: false,
      json: {
        schema: z.object({
          name: z.string().min(1).max(200).nullable().optional(),
          project_id: ProjectIdRefSchema.nullable().optional(),
          folder_id: UuidSchema.nullable().optional(),
        }),
        example: { name: "Detached Variant" },
      },
    },
    responses: {
      201: {
        description: "New standalone asset created from detached version.",
        schema: z.object({ data: AssetDtoSchema }),
      },
    },
    errors: [400, 401, 404, 409],
  },
];

export default assetsOpenApiRoutes;
