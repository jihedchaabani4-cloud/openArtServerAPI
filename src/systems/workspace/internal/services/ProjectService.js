/**
 * System 8: Workspace — ProjectService (Internal)
 * @owns System 8: Workspace — project lifecycle, default project resolution, naming, user scoping, and canonical v1 Project DTO mapping.
 */
import { createLogger, parsePaginationParams, ValidationError } from "#shared";
import { hasInFlightMedia, MediaConflictError } from "#media/tools";
import { folderRepository } from "../db/FolderRepository.js";
import {
    WorkspaceError,
    WorkspaceValidationError,
    WorkspaceNotFoundError,
    WorkspaceConflictError,
} from "../errors.js";

const logger = createLogger("workspace:project");

const DEFAULT_PROJECT_NAME = "Untitled Project";
const MAX_PROJECT_NAME_LENGTH = 100;

/**
 * Maps a raw database `public.project` row to the canonical /v1 Project DTO (100% snake_case).
 *
 * @param {Object|null} row
 * @returns {{ id: string, name: string, is_default: boolean, thumbnail_url: string|null, created_at: string|null }|null}
 */
export function toProjectDto(row) {
    if (!row || typeof row !== "object") return null;

    let thumbnailUrl = null;
    if (typeof row.thumbnail_url === "string" && row.thumbnail_url.trim().length > 0) {
        thumbnailUrl = row.thumbnail_url;
    } else if (Array.isArray(row.media)) {
        const candidate = row.media.find(
            (m) =>
                m &&
                typeof m.url === "string" &&
                m.url.trim().length > 0 &&
                String(m.status || "").toLowerCase() !== "failed"
        );
        thumbnailUrl = candidate?.url ?? null;
    }

    return {
        id: row.id,
        name: row.project_name ?? row.name ?? DEFAULT_PROJECT_NAME,
        is_default: Boolean(row.is_default),
        thumbnail_url: thumbnailUrl,
        created_at: row.create_time ?? row.created_at ?? null,
    };
}

function validateProjectName(rawName, { allowOmitted = false } = {}) {
    if (rawName === undefined || rawName === null) {
        if (allowOmitted) return DEFAULT_PROJECT_NAME;
        const err = new ValidationError("invalid_parameter", "Project name is required.", {
            statusCode: 400,
            context: { param: "name" },
        });
        err.param = "name";
        throw err;
    }
    if (typeof rawName !== "string") {
        const err = new ValidationError("invalid_parameter", "Project name must be a string.", {
            statusCode: 400,
            context: { param: "name" },
        });
        err.param = "name";
        throw err;
    }
    const trimmed = rawName.trim();
    if (trimmed.length < 1 || trimmed.length > MAX_PROJECT_NAME_LENGTH) {
        const err = new ValidationError(
            "invalid_parameter",
            `Project name must be between 1 and ${MAX_PROJECT_NAME_LENGTH} characters.`,
            {
                statusCode: 400,
                context: { param: "name", max: MAX_PROJECT_NAME_LENGTH },
            }
        );
        err.param = "name";
        err.details = { max: MAX_PROJECT_NAME_LENGTH };
        throw err;
    }
    return trimmed;
}

export class ProjectService {
    /**
     * @param {Object} deps
     * @param {import("../db/ProjectRepository.js").ProjectRepository} deps.projectRepo
     * @param {import("../db/FolderRepository.js").FolderRepository|null} [deps.folderRepo=null]
     * @param {Object|null} [deps.mediaRepo=null]
     */
    constructor({ projectRepo, folderRepo = null, mediaRepo = null } = {}) {
        this.projectRepo = projectRepo;
        this.folderRepo = folderRepo || folderRepository;
        this.mediaRepo = mediaRepo;
    }

    async _findOwnedProjectRecord(projectId, userId) {
        if (typeof this.projectRepo?.findOwnedProject === "function") {
            return this.projectRepo.findOwnedProject(projectId, userId);
        }
        if (typeof this.projectRepo?.findByUser === "function") {
            const matches = await this.projectRepo.findByUser(userId, projectId);
            return matches?.[0] || null;
        }
        return null;
    }

    /**
     * Atomically ensures and returns the user's single default project as a canonical Project DTO.
     */
    async ensureDefaultProject(userId) {
        if (!userId) {
            throw new WorkspaceError("UNAUTHORIZED", "Authentication required", {
                statusCode: 401,
                category: "USER_FAULT",
            });
        }

        const row = await this.projectRepo.ensureDefaultProject(userId);
        if (!row) {
            throw new WorkspaceError(
                "DEFAULT_PROJECT_RESOLUTION_FAILED",
                "Failed to resolve default project.",
                { statusCode: 500 }
            );
        }

        return toProjectDto(row);
    }

    /**
     * Resolves an optional projectId / folderId into a verified owned project UUID:
     *   1. Explicit `projectId` (other than `"default"`): verifies ownership (404 if missing/foreign).
     *   2. Omitted/`"default"` `projectId` + explicit `folderId`: verifies owned folder (404 if missing/foreign) and returns `folder.project_id`.
     *   3. Omitted/`"default"` `projectId` and no `folderId`: calls `ensureDefaultProject(userId)` and returns `defaultProject.id`.
     */
    async resolveProjectId({ userId, projectId = null, folderId = null } = {}) {
        if (!userId) {
            throw new WorkspaceError("UNAUTHORIZED", "Authentication required", {
                statusCode: 401,
                category: "USER_FAULT",
            });
        }

        const cleanProjectId = typeof projectId === "string" ? projectId.trim() : "";
        const cleanFolderId = typeof folderId === "string" ? folderId.trim() : "";

        if (cleanProjectId && cleanProjectId !== "default") {
            const owned = await this._findOwnedProjectRecord(cleanProjectId, userId);
            if (!owned) {
                throw new WorkspaceNotFoundError("Project not found", {
                    resourceId: cleanProjectId,
                    code: "project_not_found",
                });
            }
            return owned.id || cleanProjectId;
        }

        if (cleanFolderId) {
            const ownedFolder = await this.folderRepo?.findOwned?.(cleanFolderId, userId);
            if (!ownedFolder) {
                throw new WorkspaceNotFoundError("Folder not found", {
                    resourceId: cleanFolderId,
                    code: "folder_not_found",
                });
            }
            return ownedFolder.project_id;
        }

        const defaultProject = await this.ensureDefaultProject(userId);
        return defaultProject.id;
    }

    /**
     * Retrieves a single owned project by UUID or `"default"` alias.
     * Auto-provisions the default project when `id === "default"`.
     */
    async getProject({ id, userId } = {}) {
        if (!userId) {
            throw new WorkspaceError("UNAUTHORIZED", "Authentication required", {
                statusCode: 401,
                category: "USER_FAULT",
            });
        }
        if (!id || typeof id !== "string" || !id.trim()) {
            throw new WorkspaceValidationError("Project ID is required", { field: "id" });
        }

        const cleanId = id.trim();
        if (cleanId === "default") {
            const defaultRow = await this.projectRepo.ensureDefaultProject(userId);
            if (!defaultRow) {
                throw new WorkspaceError(
                    "DEFAULT_PROJECT_RESOLUTION_FAILED",
                    "Failed to resolve default project.",
                    { statusCode: 500 }
                );
            }
            if (defaultRow.id && typeof this.projectRepo.findOwnedWithThumbnail === "function") {
                const hydrated = await this.projectRepo.findOwnedWithThumbnail(defaultRow.id, userId);
                if (hydrated) return toProjectDto(hydrated);
            }
            return toProjectDto(defaultRow);
        }

        const row =
            typeof this.projectRepo.findOwnedWithThumbnail === "function"
                ? await this.projectRepo.findOwnedWithThumbnail(cleanId, userId)
                : await this._findOwnedProjectRecord(cleanId, userId);

        if (!row) {
            throw new WorkspaceNotFoundError("Project not found", {
                resourceId: cleanId,
                code: "project_not_found",
            });
        }

        return toProjectDto(row);
    }

    /**
     * Keyset-paginated list of projects owned by userId.
     * Returns `{ data: Project[], meta: { limit, has_more, next_cursor } }`.
     */
    async listProjects({ userId, limit = 20, cursor = null } = {}) {
        if (!userId) {
            throw new WorkspaceError("UNAUTHORIZED", "Authentication required", {
                statusCode: 401,
                category: "USER_FAULT",
            });
        }

        const { limit: parsedLimit, decodedCursor } = parsePaginationParams(
            { limit, cursor },
            { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
        );

        const { items, hasMore, nextCursor } = await this.projectRepo.listPaginated({
            userId,
            limit: parsedLimit,
            decodedCursor,
        });

        return {
            data: (items || []).map(toProjectDto),
            meta: {
                limit: parsedLimit,
                has_more: Boolean(hasMore),
                next_cursor: hasMore ? (nextCursor ?? null) : null,
            },
        };
    }

    /**
     * Legacy compatibility helper returning all projects owned by userId as canonical DTOs.
     */
    async listUserProjects(userId) {
        if (!userId) {
            throw new WorkspaceError("UNAUTHORIZED", "Authentication required", {
                statusCode: 401,
                category: "USER_FAULT",
            });
        }

        const rawProjects = await this.projectRepo.findProjectsWithThumbnails(userId);
        return (rawProjects || []).map(toProjectDto);
    }

    /**
     * Creates a new project with default name `"Untitled Project"` when omitted.
     * Validates explicit names to 1..100 characters.
     */
    async createProject({ userId, name } = {}) {
        if (!userId) {
            throw new WorkspaceError("UNAUTHORIZED", "Authentication required", {
                statusCode: 401,
                category: "USER_FAULT",
            });
        }

        const resolvedName = validateProjectName(name, { allowOmitted: true });

        const data = await this.projectRepo.insertProject({
            projectName: resolvedName,
            userId,
        });

        logger.info({ userId, projectId: data.id }, "Project created");

        return toProjectDto(data);
    }

    /**
     * Updates an owned project's name. Supports UUID or `"default"`.
     * Throws 404 if project does not exist or belongs to another user.
     */
    async updateProject({ id, projectId, userId, name } = {}) {
        const targetId = (projectId || id || "").trim();
        if (!userId) {
            throw new WorkspaceError("UNAUTHORIZED", "Authentication required", {
                statusCode: 401,
                category: "USER_FAULT",
            });
        }
        if (!targetId) {
            throw new WorkspaceValidationError("Project ID is required", { field: "id" });
        }

        const resolvedName = validateProjectName(name, { allowOmitted: false });

        let resolvedId = targetId;
        if (targetId === "default") {
            const defaultRow = await this.projectRepo.ensureDefaultProject(userId);
            if (!defaultRow?.id) {
                throw new WorkspaceNotFoundError("Project not found", {
                    resourceId: targetId,
                    code: "project_not_found",
                });
            }
            resolvedId = defaultRow.id;
        } else {
            const existing = await this._findOwnedProjectRecord(targetId, userId);
            if (!existing) {
                logger.warn({ userId, projectId: targetId }, "Foreign or non-existent project update denied");
                throw new WorkspaceNotFoundError("Project not found", {
                    resourceId: targetId,
                    code: "project_not_found",
                });
            }
        }

        const updated = await this.projectRepo.updateProjectName(resolvedId, userId, resolvedName);
        if (typeof this.projectRepo.findOwnedWithThumbnail === "function") {
            const hydrated = await this.projectRepo.findOwnedWithThumbnail(resolvedId, userId);
            if (hydrated) return toProjectDto(hydrated);
        }

        return toProjectDto(updated);
    }

    /**
     * Deletes an owned project.
     * Throws 404 if missing/foreign, 409 `default_project_protected` if `is_default === true`,
     * and 409 `MEDIA_PROCESSING` if project has in-flight media.
     */
    async deleteProject({ projectId, id, userId } = {}) {
        const targetId = (projectId || id || "").trim();
        if (!userId) {
            throw new WorkspaceError("UNAUTHORIZED", "Authentication required", {
                statusCode: 401,
                category: "USER_FAULT",
            });
        }
        if (!targetId) {
            throw new WorkspaceValidationError("Project ID is required", { field: "id" });
        }

        if (targetId === "default") {
            throw new WorkspaceConflictError("The default project cannot be deleted.", {
                code: "default_project_protected",
                context: { projectId: "default" },
            });
        }

        const existing = await this._findOwnedProjectRecord(targetId, userId);
        if (!existing) {
            logger.warn({ userId, projectId: targetId }, "Foreign or non-existent project delete denied");
            throw new WorkspaceNotFoundError("Project not found", {
                resourceId: targetId,
                code: "project_not_found",
            });
        }

        if (existing.is_default === true) {
            throw new WorkspaceConflictError("The default project cannot be deleted.", {
                code: "default_project_protected",
                context: { projectId: targetId },
            });
        }

        if (this.mediaRepo) {
            let hasInFlight = false;
            if (typeof this.mediaRepo.hasInFlightMediaByProjectId === "function") {
                hasInFlight = await this.mediaRepo.hasInFlightMediaByProjectId(targetId);
            } else if (typeof this.mediaRepo.findByProjectAll === "function") {
                const projectMedia = await this.mediaRepo.findByProjectAll(targetId);
                hasInFlight = hasInFlightMedia(projectMedia);
            }
            if (hasInFlight) {
                throw new MediaConflictError("Cannot delete project while media is still processing", {
                    context: { projectId: targetId },
                });
            }
        }

        await this.projectRepo.deleteOwnedProject(targetId, userId);
        logger.info({ userId, projectId: targetId }, "Project deleted");

        return { id: targetId, deleted: true };
    }
}
export default ProjectService;
