/**
 * System 8: Workspace — /v1/trash Controller (Internal)
 *
 * Pure HTTP adapter: validates inbound params/query/body with Zod, delegates to TrashService,
 * emits canonical /v1 { data } / { data, meta } envelopes in 100% snake_case, and forwards
 * all errors to Express error middleware via next(err).
 */
import { validateSchema, z } from "#shared";
import { getTrashService } from "../services/serviceAccessor.js";
import { WorkspaceError } from "../../errors.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidSchema = z.string().regex(UUID_REGEX, "Must be a valid UUID.");
const projectIdRefSchema = z.union([z.literal("default"), uuidSchema]);

const assetIdParamSchema = z.object({
    asset_id: uuidSchema,
});

const listTrashQuerySchema = z.object({
    project_id: projectIdRefSchema.optional(),
});

const bulkTrashBodySchema = z
    .object({
        asset_ids: z
            .array(uuidSchema)
            .min(1, "asset_ids must contain at least one asset ID.")
            .max(100, "Cannot process more than 100 assets per request.")
            .optional(),
        all: z.boolean().optional(),
        project_id: projectIdRefSchema.nullable().optional(),
    })
    .superRefine((val, ctx) => {
        const isAll = val.all === true;
        const hasIds = val.asset_ids !== undefined;
        if (isAll && hasIds) {
            ctx.addIssue({
                code: "custom",
                path: ["asset_ids"],
                message: "Cannot specify both 'asset_ids' and 'all: true'.",
            });
        } else if (!isAll && !hasIds) {
            ctx.addIssue({
                code: "custom",
                path: ["asset_ids"],
                message: "Either 'asset_ids' or 'all: true' is required.",
            });
        }
    });

function requireTrashService() {
    const trashService = getTrashService();
    if (!trashService) {
        throw new WorkspaceError("WORKSPACE_CONFIGURATION_ERROR", "TrashService not initialized", {
            statusCode: 500,
        });
    }
    return trashService;
}

function normalizeOptionalQueryParam(value) {
    if (value === undefined || value === null || value === "") return undefined;
    return value;
}

/**
 * GET /v1/trash
 * Lists trashed assets for the authenticated user with keyset pagination.
 */
export async function listTrash(req, res, next) {
    try {
        const trashService = requireTrashService();
        const rawQuery = req.query && typeof req.query === "object" ? req.query : {};
        const query = validateSchema(
            listTrashQuerySchema,
            { project_id: normalizeOptionalQueryParam(rawQuery.project_id) },
            "query"
        );

        const result = await trashService.listTrashed({
            userId: req.user?.id,
            projectId: query.project_id ?? null,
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
}

/**
 * POST /v1/trash/:asset_id/restore
 * Restores a single trashed asset owned by the authenticated user.
 */
export async function restoreTrashOne(req, res, next) {
    try {
        const trashService = requireTrashService();
        const params = validateSchema(assetIdParamSchema, req.params ?? {}, "params");

        const data = await trashService.restoreOne({
            assetId: params.asset_id,
            userId: req.user?.id,
        });

        return res.status(200).json({ data });
    } catch (err) {
        return next(err);
    }
}

/**
 * POST /v1/trash/restore
 * Bulk restores trashed assets (`{ asset_ids }` XOR `{ all: true, project_id? }`).
 */
export async function restoreTrashBulk(req, res, next) {
    try {
        const trashService = requireTrashService();
        const body = validateSchema(bulkTrashBodySchema, req.body ?? {}, "body");

        const data = await trashService.restoreBulk({
            userId: req.user?.id,
            assetIds: body.asset_ids,
            all: body.all,
            projectId: body.project_id ?? null,
        });

        return res.status(200).json({ data });
    } catch (err) {
        return next(err);
    }
}

/**
 * DELETE /v1/trash/:asset_id
 * Permanently deletes a single trashed asset owned by the authenticated user.
 */
export async function deleteTrashOne(req, res, next) {
    try {
        const trashService = requireTrashService();
        const params = validateSchema(assetIdParamSchema, req.params ?? {}, "params");

        const data = await trashService.deleteOne({
            assetId: params.asset_id,
            userId: req.user?.id,
        });

        return res.status(200).json({ data });
    } catch (err) {
        return next(err);
    }
}

/**
 * DELETE /v1/trash
 * Permanently deletes selected trashed assets or empties trash (`{ asset_ids }` XOR `{ all: true, project_id? }`).
 */
export async function deleteTrashBulk(req, res, next) {
    try {
        const trashService = requireTrashService();
        const body = validateSchema(bulkTrashBodySchema, req.body ?? {}, "body");

        const data = await trashService.deleteBulk({
            userId: req.user?.id,
            assetIds: body.asset_ids,
            all: body.all,
            projectId: body.project_id ?? null,
        });

        return res.status(200).json({ data });
    } catch (err) {
        return next(err);
    }
}
