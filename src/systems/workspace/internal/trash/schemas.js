/**
 * Trash Peer Module — OpenAPI 3.1 Route Contracts (`/v1/trash`)
 */
import { z } from "#shared";

const UuidSchema = z.string().uuid();
const ProjectIdRefSchema = z.union([z.literal("default"), UuidSchema]);

const PaginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

const TrashedAssetSummarySchema = z.object({
  id: UuidSchema,
  project_id: UuidSchema,
  name: z.string(),
  source_type: z.enum(["generation", "upload"]).optional(),
  primary_media_id: UuidSchema.nullable().optional(),
  primary_media_url: z.string().url().nullable().optional(),
  deleted_at: z.string().datetime().nullable(),
  created_at: z.string().datetime().nullable().optional(),
});

const BulkTrashBodySchema = z.object({
  asset_ids: z
    .array(UuidSchema)
    .min(1)
    .max(100)
    .optional()
    .describe("Explicit trashed asset UUIDs (1..100). Mutually exclusive with `all: true`."),
  all: z
    .boolean()
    .optional()
    .describe("Operate on all trashed assets (optionally scoped by `project_id`). Mutually exclusive with `asset_ids`."),
  project_id: ProjectIdRefSchema.nullable()
    .optional()
    .describe("Optional project UUID or `'default'` scope when `all: true`."),
});

export const trashOpenApiRoutes = [
  {
    method: "get",
    path: "/v1/trash",
    operationId: "listTrash",
    tags: ["Trash"],
    summary: "List trashed assets",
    description:
      "Lists soft-deleted Assets (`assets.deleted_at IS NOT NULL`) owned by the user, ordered by `deleted_at DESC`. Characters, Elements, Folders, and raw Media delete permanently and never appear in Trash.",
    auth: "required",
    query: z.object({
      project_id: ProjectIdRefSchema.optional().describe("Optional project UUID or `'default'` filter."),
      limit: z.number().int().min(1).max(100).default(20).optional(),
      cursor: z.string().optional(),
    }),
    responses: {
      200: {
        description: "Paginated trashed assets.",
        schema: z.object({
          data: z.array(TrashedAssetSummarySchema),
          meta: PaginationMetaSchema,
        }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "post",
    path: "/v1/trash/restore",
    operationId: "restoreTrashBulk",
    tags: ["Trash"],
    summary: "Restore multiple trashed assets",
    description: "Restores either explicit `asset_ids` (1–100) OR `all: true` (optionally scoped by `project_id`).",
    auth: "required",
    requestBody: {
      required: true,
      json: {
        schema: BulkTrashBodySchema,
        example: { asset_ids: ["66666666-6666-4666-8666-666666666666"] },
      },
    },
    responses: {
      200: {
        description: "Trashed assets restored.",
        schema: z.object({
          data: z.object({
            restored_count: z.number().int().min(0),
            asset_ids: z.array(UuidSchema),
          }),
        }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "post",
    path: "/v1/trash/{asset_id}/restore",
    operationId: "restoreTrashOne",
    tags: ["Trash"],
    summary: "Restore a single trashed asset",
    description: "Clears `deleted_at` on a single owned trashed asset and returns the restored Asset.",
    auth: "required",
    params: z.object({
      asset_id: UuidSchema.describe("Trashed Asset UUID."),
    }),
    responses: {
      200: {
        description: "Asset restored.",
        schema: z.object({ data: TrashedAssetSummarySchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "delete",
    path: "/v1/trash",
    operationId: "deleteTrashBulk",
    tags: ["Trash"],
    summary: "Permanently delete trashed assets",
    description:
      "Permanently deletes selected trashed `asset_ids` (1–100) OR empties trash with `all: true` (optionally scoped by `project_id`), reaping 3-table orphaned media and cloud storage.",
    auth: "required",
    requestBody: {
      required: true,
      json: {
        schema: BulkTrashBodySchema,
        example: { all: true },
      },
    },
    responses: {
      200: {
        description: "Trashed assets permanently deleted.",
        schema: z.object({
          data: z.object({
            deleted_count: z.number().int().min(0),
            asset_ids: z.array(UuidSchema),
            reaped_media_count: z.number().int().min(0).optional(),
          }),
        }),
      },
    },
    errors: [400, 401, 404, 409, 429],
  },
  {
    method: "delete",
    path: "/v1/trash/{asset_id}",
    operationId: "deleteTrashOne",
    tags: ["Trash"],
    summary: "Permanently delete a single trashed asset",
    description: "Permanently deletes one owned trashed asset and reaps any unreferenced media blobs.",
    auth: "required",
    params: z.object({
      asset_id: UuidSchema.describe("Trashed Asset UUID."),
    }),
    responses: {
      200: {
        description: "Trashed asset permanently deleted.",
        schema: z.object({
          data: z.object({
            id: UuidSchema,
            deleted: z.literal(true),
          }),
        }),
      },
    },
    errors: [400, 401, 404, 409, 429],
  },
];

export default trashOpenApiRoutes;
