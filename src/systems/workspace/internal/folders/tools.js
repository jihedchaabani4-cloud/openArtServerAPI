/**
 * Folders Peer Module — Internal Black-Box Entrypoint (Layer 2)
 */
import { FolderRepository, folderRepository } from "./db/FolderRepository.js";
import { FolderService } from "./services/FolderService.js";
import { createFolderQueryPort } from "./services/folderQuery.js";
import {
    setFolderServices,
    getFolderService,
    getFolderRepository,
} from "./services/serviceAccessor.js";

export function configureFolders(services = {}) {
    setFolderServices(services);
}

export async function validateFolderUsable({ folderId, userId, projectId } = {}) {
    return getFolderService().validateAndAssertUsable(folderId, userId, projectId);
}

export async function getSubtreeFolderIds({ folderId, projectId, userId } = {}) {
    return getFolderService().getSubtreeFolderIds({ folderId, projectId, userId });
}

export {
    FolderRepository,
    folderRepository,
    FolderService,
    createFolderQueryPort,
    getFolderService,
    getFolderRepository,
};
