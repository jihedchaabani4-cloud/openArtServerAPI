/**
 * System 8: Workspace — /v1/folders Controller (Internal)
 *
 * Pure HTTP adapter: validates inbound params/query/body with Zod, delegates to FolderService,
 * emits canonical /v1 { data } / { data, meta } envelopes in 100% snake_case, and forwards
 * all errors to Express error middleware via next(err).
 */
import { createLogger, validateSchema, z } from "#shared";
import { getFolderService } from "../services/serviceAccessor.js";

const controllerLogger = createLogger("workspace:folders_controller");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidSchema = z.string().regex(UUID_REGEX, "Must be a valid UUID.");
const projectIdRefSchema = z.union([z.literal("default"), uuidSchema]);

const folderIdParamSchema = z.object({
    id: uuidSchema,
});

const listFoldersQuerySchema = z.object({
    project_id: projectIdRefSchema.optional(),
    parent_id: z.union([z.literal("root"), uuidSchema]).optional(),
});

const createFolderBodySchema = z.object({
    name: z.string().optional(),
    project_id: projectIdRefSchema.nullable().optional(),
    parent_id: uuidSchema.nullable().optional(),
    color: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
});

const updateFolderBodySchema = z.object({
    name: z.string().optional(),
    parent_id: uuidSchema.nullable().optional(),
    color: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    position: z.number().int().min(0, "Position must be a non-negative integer.").optional(),
});

function normalizeOptionalQueryParam(value) {
    if (value === undefined || value === null || value === "") return undefined;
    return value;
}

/**
 * GET /v1/folders
 * Lists folders owned by the authenticated user with keyset pagination (`mode: "folder"`).
 */
export const listFolders = async (req, res, next) => {
    try {
        const userId = req.user?.id;
        const rawQuery = req.query && typeof req.query === "object" ? req.query : {};
        const query = validateSchema(
            listFoldersQuerySchema,
            {
                project_id: normalizeOptionalQueryParam(rawQuery.project_id),
                parent_id: normalizeOptionalQueryParam(rawQuery.parent_id),
            },
            "query"
        );

        const folderService = getFolderService();
        const result = await folderService.listFolders({
            userId,
            projectId: query.project_id ?? null,
            parentId: query.parent_id,
            limit: rawQuery.limit,
            cursor: rawQuery.cursor,
        });

        return res.status(200).json({
            data: result.data,
            meta: result.meta,
        });
    } catch (err) {
        return next(err);
    }
};

/**
 * POST /v1/folders
 * Creates a new folder. `project_id` is optional (inferred from `parent_id` or default project).
 */
export const createFolder = async (req, res, next) => {
    try {
        const userId = req.user?.id;
        const body = validateSchema(createFolderBodySchema, req.body ?? {}, "body");

        controllerLogger.debug(
            { userId, projectId: body.project_id, parentId: body.parent_id, name: body.name },
            "POST /v1/folders"
        );

        const folderService = getFolderService();
        const data = await folderService.createFolder({
            userId,
            projectId: body.project_id ?? null,
            parentId: body.parent_id ?? null,
            name: body.name,
            color: body.color ?? null,
            description: body.description ?? null,
        });

        return res.status(201).json({ data });
    } catch (err) {
        return next(err);
    }
};

/**
 * GET /v1/folders/:id
 * Retrieves a single owned folder with active asset_count.
 */
export const getFolder = async (req, res, next) => {
    try {
        const userId = req.user?.id;
        const params = validateSchema(folderIdParamSchema, req.params ?? {}, "params");

        const folderService = getFolderService();
        const data = await folderService.getFolder({
            folderId: params.id,
            userId,
        });

        return res.status(200).json({ data });
    } catch (err) {
        return next(err);
    }
};

/**
 * PATCH /v1/folders/:id
 * Updates only the fields provided in the body (name, color, description, parent_id, position).
 */
export const updateFolder = async (req, res, next) => {
    try {
        const userId = req.user?.id;
        const params = validateSchema(folderIdParamSchema, req.params ?? {}, "params");
        const body = validateSchema(updateFolderBodySchema, req.body ?? {}, "body");

        controllerLogger.debug({ folderId: params.id, userId, patch: body }, "PATCH /v1/folders/:id");

        const folderService = getFolderService();
        const data = await folderService.updateFolder({
            folderId: params.id,
            userId,
            patch: body,
        });

        return res.status(200).json({ data });
    } catch (err) {
        return next(err);
    }
};

/**
 * DELETE /v1/folders/:id
 * Permanently deletes the folder and its descendant subfolders after moving
 * all contained assets to Trash and unlinking them to the project root.
 */
export const deleteFolder = async (req, res, next) => {
    try {
        const userId = req.user?.id;
        const params = validateSchema(folderIdParamSchema, req.params ?? {}, "params");

        controllerLogger.debug({ folderId: params.id, userId }, "DELETE /v1/folders/:id");

        const folderService = getFolderService();
        const data =
            typeof folderService.deleteFolder === "function"
                ? await folderService.deleteFolder({ folderId: params.id, userId })
                : (await folderService.remove({ folderId: params.id, userId }), { id: params.id, deleted: true });

        return res.status(200).json({ data });
    } catch (err) {
        return next(err);
    }
};
