/**
 * System 8: Workspace — Public Tools Gateway (#workspace/tools)
 *
 * Sealed surface exposing inter-system programmatic tools with pure DTO contracts (Rule 8),
 * composition-root wiring classes, and canonical Workspace typed errors.
 * Enforces the Two-Gateway Rule (Rule 2) and isolates internal/ (Rule 1, R10).
 */

import { ProjectRepository, projectRepository } from "../internal/db/ProjectRepository.js";
import { FolderRepository } from "../internal/db/FolderRepository.js";
import { TrashRepository, trashRepository } from "../internal/db/TrashRepository.js";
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

import { setWorkspaceServices } from "../internal/services/serviceAccessor.js";

// System-managed singletons (configured by container at bootstrap)
let _defaultTrashService = null;

export function configureWorkspace(services = {}) {
    if ("trashService" in services) _defaultTrashService = services.trashService || null;
    setWorkspaceServices(services);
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

    if (itemType === "character" || itemType === "element") {
        throw new WorkspaceValidationError(
            `TrashService must be configured to delete standalone ${itemType} items (entities do not use public.trash)`
        );
    }

    // Fallback: direct trash persistence (container assets only)
    const inserted = await trashRepository.insertIfAbsent({
        assetId: itemId,
        workflowId: itemId,
        userId,
        deletedBy: userId,
    });
    return {
        assetId: itemId,
        workflowId: itemId,
        trashed: Boolean(inserted),
        unlinkedMediaCount: 0,
        deletedOrphanCount: 0,
        deletedMediaCount: 0,
        storageFailures: [],
    };
}

// ── Sealed Public Surface Exports ──────────────────────────────────
export {
    ProjectService,
    ProjectReadService,
    FolderService,
    TrashService,
    ProjectRepository,
    FolderRepository,
    TrashRepository,
    trashRepository,
    WorkspaceError,
    WorkspaceValidationError,
    WorkspaceNotFoundError,
    WorkspaceConflictError,
    WorkspaceUnauthorizedError,
    FolderError,
};
