/**
 * Folders Peer Module — OpenAPI 3.1 Route Contracts (`/v1/folders`)
 */
import { z } from "#shared";

const UuidSchema = z.string().uuid();
const ProjectIdRefSchema = z.union([z.literal("default"), UuidSchema]);

const PaginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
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

export const foldersOpenApiRoutes = [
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
];

export default foldersOpenApiRoutes;
