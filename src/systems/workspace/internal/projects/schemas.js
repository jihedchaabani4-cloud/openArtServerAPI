/**
 * Projects Peer Module — OpenAPI 3.1 Route Contracts (`/v1/projects`)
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

export const projectsOpenApiRoutes = [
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
];

export default projectsOpenApiRoutes;
