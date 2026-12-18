/**
 * System 6: Workspace — OpenAPI 3.1 Route Contracts (`/v1/projects`, `/v1/folders`, `/v1/trash`)
 *
 * Pure Zod v4 contract definitions co-located with Workspace system.
 * Re-exported via `#workspace/api` as `v1OpenApiRoutes`.
 */
import { z } from "#shared";

const UuidSchema = z.string().uuid();
const ProjectIdRefSchema = z.union([z.literal("default"), UuidSchema]);

const PaginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

const ProjectDtoSchema = z.object({
  id: UuidSchema,
  name: z.string(),
  is_default: z.boolean().describe("True for the user's auto-provisioned default project (cannot be deleted)."),
  thumbnail_url: z.string().url().nullable(),
  created_at: z.string().datetime().nullable(),
});

const FolderDtoSchema = z.object({
  id: UuidSchema,
  project_id: UuidSchema,
  parent_id: UuidSchema.nullable(),
  name: z.string(),
  color: z.string().nullable(),
  description: z.string().nullable(),
  position: z.number().int().min(0),
  asset_count: z.number().int().min(0),
  created_at: z.string().datetime().nullable(),
  updated_at: z.string().datetime().nullable().optional(),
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

export const v1OpenApiRoutes = [
  // ── Projects (/v1/projects) ────────────────────────────────────────────────
  {
    method: "get",
    path: "/v1/projects",
    operationId: "listProjects",
    tags: ["Projects"],
    summary: "List projects",
    description: "Returns cursor-paginated projects owned by the authenticated user.",
    auth: "required",
    query: z.object({
      limit: z.number().int().min(1).max(100).default(20).optional().describe("Page size (1–100, default 20)."),
      cursor: z.string().optional().describe("Opaque keyset pagination cursor from `meta.next_cursor`."),
    }),
    responses: {
      200: {
        description: "Paginated list of owned projects.",
        schema: z.object({
          data: z.array(ProjectDtoSchema),
          meta: PaginationMetaSchema,
        }),
      },
    },
    errors: [400, 401],
  },
  {
    method: "post",
    path: "/v1/projects",
    operationId: "createProject",
    tags: ["Projects"],
    summary: "Create a project",
    description: "Creates a new project workspace for organizing assets, folders, characters, elements, and generations.",
    auth: "required",
    requestBody: {
      required: false,
      json: {
        schema: z.object({
          name: z.string().min(1).max(100).optional().describe("Project display name (defaults to 'Untitled Project')."),
        }),
        example: { name: "Autumn Campaign 2026" },
      },
    },
    responses: {
      201: {
        description: "Project created.",
        schema: z.object({ data: ProjectDtoSchema }),
        example: {
          data: {
            id: "33333333-3333-4333-8333-333333333333",
            name: "Autumn Campaign 2026",
            is_default: false,
            thumbnail_url: null,
            created_at: "2026-12-18T12:00:00.000Z",
          },
        },
      },
    },
    errors: [400, 401],
  },
  {
    method: "get",
    path: "/v1/projects/{id}",
    operationId: "getProject",
    tags: ["Projects"],
    summary: "Get a project",
    description: "Retrieves a single owned project by UUID, or `'default'` to resolve the user's auto-provisioned default project.",
    auth: "required",
    params: z.object({
      id: ProjectIdRefSchema.describe("Project UUID or `'default'`."),
    }),
    responses: {
      200: {
        description: "Owned project.",
        schema: z.object({ data: ProjectDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "patch",
    path: "/v1/projects/{id}",
    operationId: "updateProject",
    tags: ["Projects"],
    summary: "Rename a project",
    description: "Updates the name of an owned project (including the `'default'` project).",
    auth: "required",
    params: z.object({
      id: ProjectIdRefSchema.describe("Project UUID or `'default'`."),
    }),
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          name: z.string().min(1).max(100).describe("New project name (1–100 chars)."),
        }),
        example: { name: "Winter Lookbook" },
      },
    },
    responses: {
      200: {
        description: "Updated project.",
        schema: z.object({ data: ProjectDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "delete",
    path: "/v1/projects/{id}",
    operationId: "deleteProject",
    tags: ["Projects"],
    summary: "Delete a project",
    description:
      "Hard-deletes an owned non-default project. Fails with `409 default_project_protected` if `is_default === true`, or `409 media_processing` if any media in the project is still processing.",
    auth: "required",
    params: z.object({
      id: ProjectIdRefSchema.describe("Project UUID (default project cannot be deleted)."),
    }),
    responses: {
      200: {
        description: "Project deleted.",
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

  // ── Folders (/v1/folders) ──────────────────────────────────────────────────
  {
    method: "get",
    path: "/v1/folders",
    operationId: "listFolders",
    tags: ["Folders"],
    summary: "List folders",
    description: "Lists owned folders with keyset pagination, optionally filtered by `project_id` and `parent_id` (`'root'` or UUID).",
    auth: "required",
    query: z.object({
      project_id: ProjectIdRefSchema.optional().describe("Filter by project UUID or `'default'`. Omit for user-wide."),
      parent_id: z.union([z.literal("root"), UuidSchema]).optional().describe("`'root'` for top-level folders or parent folder UUID."),
      limit: z.number().int().min(1).max(100).default(50).optional().describe("Page size (1–100, default 50)."),
      cursor: z.string().optional().describe("Opaque keyset pagination cursor."),
    }),
    responses: {
      200: {
        description: "Paginated list of folders.",
        schema: z.object({
          data: z.array(FolderDtoSchema),
          meta: PaginationMetaSchema,
        }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "post",
    path: "/v1/folders",
    operationId: "createFolder",
    tags: ["Folders"],
    summary: "Create a folder",
    description:
      "Creates a folder (max nesting depth 3, max 50 folders/project). `project_id` is optional and inferred from `parent_id` or the user's default project.",
    auth: "required",
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          name: z.string().min(1).max(100).describe("Folder display name (unique within parent)."),
          project_id: ProjectIdRefSchema.nullable().optional().describe("Optional project UUID or `'default'`."),
          parent_id: UuidSchema.nullable().optional().describe("Optional parent folder UUID."),
          color: z.string().nullable().optional().describe("Optional hex/tag color string."),
          description: z.string().nullable().optional().describe("Optional folder description."),
        }),
        example: {
          name: "Hero Shots",
          color: "#6366F1",
          description: "Key campaign frames",
        },
      },
    },
    responses: {
      201: {
        description: "Folder created.",
        schema: z.object({ data: FolderDtoSchema }),
      },
    },
    errors: [400, 401, 404, 409, 429],
  },
  {
    method: "get",
    path: "/v1/folders/{id}",
    operationId: "getFolder",
    tags: ["Folders"],
    summary: "Get a folder",
    description: "Retrieves a single owned folder including its active `asset_count`.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Folder UUID."),
    }),
    responses: {
      200: {
        description: "Folder details.",
        schema: z.object({ data: FolderDtoSchema }),
      },
    },
    errors: [400, 401, 404],
  },
  {
    method: "patch",
    path: "/v1/folders/{id}",
    operationId: "updateFolder",
    tags: ["Folders"],
    summary: "Update a folder",
    description: "Updates folder name, color, description, position, or parent folder (enforces cycle, depth, and sibling-uniqueness checks).",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Folder UUID."),
    }),
    requestBody: {
      required: true,
      json: {
        schema: z.object({
          name: z.string().min(1).max(100).optional(),
          parent_id: UuidSchema.nullable().optional(),
          color: z.string().nullable().optional(),
          description: z.string().nullable().optional(),
          position: z.number().int().min(0).optional(),
        }),
        example: { name: "Approved Hero Shots", position: 0 },
      },
    },
    responses: {
      200: {
        description: "Updated folder.",
        schema: z.object({ data: FolderDtoSchema }),
      },
    },
    errors: [400, 401, 404, 409, 429],
  },
  {
    method: "delete",
    path: "/v1/folders/{id}",
    operationId: "deleteFolder",
    tags: ["Folders"],
    summary: "Delete a folder subtree",
    description:
      "Permanently deletes the folder and its descendant subfolders, moving contained completed assets to Trash (ADR-0001). Fails with `409` if any contained asset has in-flight processing media.",
    auth: "required",
    params: z.object({
      id: UuidSchema.describe("Folder UUID."),
    }),
    responses: {
      200: {
        description: "Folder subtree deleted.",
        schema: z.object({
          data: z.object({
            id: UuidSchema,
            deleted: z.literal(true),
            deleted_folder_ids: z.array(UuidSchema).optional(),
            trashed_asset_count: z.number().int().min(0).optional(),
          }),
        }),
      },
    },
    errors: [400, 401, 404, 409, 429],
  },

  // ── Trash (/v1/trash — Asset-Only Soft-Delete Lifecycle per ADR-0018) ─────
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

export default v1OpenApiRoutes;
