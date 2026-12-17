/**
 * System 8: Workspace — Public Tools Gateway (#workspace/tools)
 *
 * Sealed surface exposing inter-system programmatic tools with pure DTO contracts (Rule 8),
 * composition-root wiring classes, and canonical Workspace typed errors.
 * Enforces the Two-Gateway Rule (Rule 2) and isolates internal/ (Rule 1, R10).
 */

import { ProjectRepository, projectRepository } from "../internal/db/ProjectRepository.js";
import { FolderRepository } from "../internal/db/FolderRepository.js";
import { ProjectService } from "../internal/services/ProjectService.js";
import { ProjectReadService } from "../internal/services/ProjectReadService.js";
import { FolderService } from "../internal/services/FolderService.js";
import { TrashService } from "../internal/services/TrashService.js";

import {
    WorkspaceError,
    WorkspaceValidationError,
    WorkspaceNotFoundError,
    WorkspaceConflictError,
    WorkspaceUnauthorizedError,
    FolderError,
} from "../internal/errors.js";

import { setWorkspaceServices, getProjectService } from "../internal/services/serviceAccessor.js";

// System-managed singletons (configured by container at bootstrap)
let _defaultTrashService = null;

export function configureWorkspace(services = {}) {
    if (services && typeof services === "object" && "trashService" in services) {
        _defaultTrashService = services.trashService || null;
    }
    setWorkspaceServices(services);
}

/**
 * Atomically provisions or returns the authenticated user's single default project.
 * Designed for IoC injection at the composition root (`src/container.js`) into
 * Identity & Media systems without introducing circular imports (Rule R14).
 *
 * @param {string|{ userId: string }} userIdOrParams
 * @returns {Promise<{ id: string, name: string, is_default: boolean, thumbnail_url: string|null, created_at: string|null }>}
 */
export async function ensureDefaultProject(userIdOrParams) {
    const userId =
        typeof userIdOrParams === "string" ? userIdOrParams : userIdOrParams?.userId;
    if (!userId) {
        throw new WorkspaceValidationError("User ID is required to ensure default project", {
            field: "user_id",
        });
    }
    return getProjectService().ensureDefaultProject(userId);
}

/**
 * Resolves an optional `projectId` / `folderId` into a verified owned project UUID:
 *   - Explicit `projectId` (not `"default"`): verifies ownership (404 if missing/foreign).
 *   - Omitted/`"default"` `projectId` + `folderId`: verifies owned folder (404 if missing/foreign) and returns `folder.project_id`.
 *   - Omitted/`"default"` `projectId` with no `folderId`: ensures and returns the default project ID.
 *
 * Designed for IoC injection at the composition root (`src/container.js`) into
 * Media & Generation systems without introducing circular imports (Rule R14).
 *
 * @param {{ userId: string, projectId?: string|null, folderId?: string|null }} params
 * @returns {Promise<string>}
 */
export async function resolveProjectId({ userId, projectId = null, folderId = null } = {}) {
    if (!userId) {
        throw new WorkspaceValidationError("User ID is required to resolve project ID", {
            field: "user_id",
        });
    }
    return getProjectService().resolveProjectId({ userId, projectId, folderId });
}


/**
 * Asserts that the specified project exists and is owned by the given user.
 *
 * @param {Object} params
 * @param {string} params.userId
 * @param {string} params.projectId
 * @returns {Promise<{ ok: boolean, project: Object }>}
 * @throws {WorkspaceValidationError|WorkspaceNotFoundError}
 */
export async function assertProjectAccess({ userId, projectId }) {
    if (!userId) {
        throw new WorkspaceValidationError("User ID is required for project access assertion");
    }
    if (!projectId) {
        throw new WorkspaceValidationError("Project ID is required for project access assertion");
    }

    const repo = projectRepository;
    const project = await repo.findOwnedProject(projectId, userId);

    if (!project) {
        throw new WorkspaceNotFoundError(`Project ${projectId} not found or foreign to user ${userId}`);
    }

    return {
        ok: true,
        project: {
            id: project.id,
            userId: project.user_id,
            name: project.project_name,
        },
    };
}

/**
 * Programmatically moves an item (workflow, element, character) to the workspace trash.
 *
 * @param {Object} params
 * @param {string} params.userId
 * @param {string} [params.itemType='workflow'] - 'workflow' | 'element' | 'character'
 * @param {string} params.itemId
 * @param {boolean} [params.trash=true]
 * @returns {Promise<Object>}
 */
export async function moveItemToTrash({ userId, itemType = "workflow", itemId, trash = true }) {
    if (!userId) {
        throw new WorkspaceValidationError("User ID is required to move item to trash");
    }
    if (!itemId) {
        throw new WorkspaceValidationError("Item ID is required to move item to trash");
    }

    if (_defaultTrashService) {
        return await _defaultTrashService.requestDelete({
            kind: itemType,
            id: itemId,
            userId,
            trash,
        });
    }

    throw new WorkspaceValidationError(
        `TrashService must be configured to move ${itemType} items to trash (soft-delete lives on assets.deleted_at)`
    );
}

// ── Sealed Public Surface Exports ──────────────────────────────────
export {
    ProjectService,
    ProjectReadService,
    FolderService,
    TrashService,
    ProjectRepository,
    FolderRepository,
    WorkspaceError,
    WorkspaceValidationError,
    WorkspaceNotFoundError,
    WorkspaceConflictError,
    WorkspaceUnauthorizedError,
    FolderError,
};
