/**
 * Service Accessor for Workspace internal controllers and tools.
 */
import { ProjectService } from "./ProjectService.js";
import { FolderService } from "./FolderService.js";
import { projectRepository } from "../db/ProjectRepository.js";
import { folderRepository } from "../db/FolderRepository.js";

let _projectService = null;
let _folderService = null;
let _trashService = null;

/**
 * Configures Workspace internal service singletons.
 * Safely ignores extra keys (e.g. legacy `generationService` / `projectReadService`)
 * while composition-root cutover completes.
 */
export function setWorkspaceServices(services = {}) {
    if (!services || typeof services !== "object") return;
    if ("projectService" in services) _projectService = services.projectService || null;
    if ("folderService" in services) _folderService = services.folderService || null;
    if ("trashService" in services) _trashService = services.trashService || null;
}

export function getProjectService() {
    if (!_projectService) {
        _projectService = new ProjectService({
            projectRepo: projectRepository,
            folderRepo: folderRepository,
        });
    }
    return _projectService;
}

export function getFolderService() {
    if (!_folderService) {
        _folderService = new FolderService({
            folderRepo: folderRepository,
            projectRepo: projectRepository,
        });
    }
    return _folderService;
}

export function getTrashService() {
    return _trashService;
}
