/**
 * System 8: Workspace — /v1/projects Controller (Internal)
 *
 * Pure HTTP adapter: validates inbound params/body with Zod, delegates to ProjectService,
 * emits canonical /v1 { data } / { data, meta } envelopes in 100% snake_case, and forwards
 * all errors to Express error middleware via next(err).
 */
import { validateSchema, z } from "#shared";
import { getProjectService } from "../services/serviceAccessor.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidSchema = z.string().regex(UUID_REGEX, "Must be a valid UUID.");
const projectIdParamSchema = z.object({
    id: z.union([z.literal("default"), uuidSchema]),
});

const createProjectBodySchema = z.object({
    name: z
        .string()
        .trim()
        .min(1, "Project name must be between 1 and 100 characters.")
        .max(100, "Project name must be between 1 and 100 characters.")
        .optional(),
});

const updateProjectBodySchema = z.object({
    name: z
        .string()
        .trim()
        .min(1, "Project name must be between 1 and 100 characters.")
        .max(100, "Project name must be between 1 and 100 characters."),
});

/** GET /v1/projects */
export const listProjects = async (req, res, next) => {
    try {
        const userId = req.user?.id;
        const projectService = getProjectService();
        const result = await projectService.listProjects({
            userId,
            limit: req.query?.limit,
            cursor: req.query?.cursor,
        });
        return res.status(200).json({
            data: result.data,
            meta: result.meta,
        });
    } catch (err) {
        return next(err);
    }
};

/** POST /v1/projects */
export const createProject = async (req, res, next) => {
    try {
        const userId = req.user?.id;
        const body = validateSchema(createProjectBodySchema, req.body ?? {}, "body");
        const projectService = getProjectService();
        const data = await projectService.createProject({
            userId,
            name: body.name,
        });
        return res.status(201).json({ data });
    } catch (err) {
        return next(err);
    }
};

/** GET /v1/projects/:id */
export const getProject = async (req, res, next) => {
    try {
        const userId = req.user?.id;
        const params = validateSchema(projectIdParamSchema, req.params ?? {}, "params");
        const projectService = getProjectService();
        const data = await projectService.getProject({
            id: params.id,
            userId,
        });
        return res.status(200).json({ data });
    } catch (err) {
        return next(err);
    }
};

/** PATCH /v1/projects/:id */
export const updateProject = async (req, res, next) => {
    try {
        const userId = req.user?.id;
        const params = validateSchema(projectIdParamSchema, req.params ?? {}, "params");
        const body = validateSchema(updateProjectBodySchema, req.body ?? {}, "body");
        const projectService = getProjectService();
        const data = await projectService.updateProject({
            id: params.id,
            userId,
            name: body.name,
        });
        return res.status(200).json({ data });
    } catch (err) {
        return next(err);
    }
};

/** DELETE /v1/projects/:id */
export const deleteProject = async (req, res, next) => {
    try {
        const userId = req.user?.id;
        const params = validateSchema(projectIdParamSchema, req.params ?? {}, "params");
        const projectService = getProjectService();
        const data = await projectService.deleteProject({
            projectId: params.id,
            userId,
        });
        return res.status(200).json({ data });
    } catch (err) {
        return next(err);
    }
};
