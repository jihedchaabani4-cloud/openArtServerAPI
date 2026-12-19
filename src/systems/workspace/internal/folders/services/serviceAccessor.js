/**
 * Folders Peer Module — Internal Service Accessor
 */
import { FolderService } from "./FolderService.js";
import { folderRepository } from "../db/FolderRepository.js";
import { getProjectRepository } from "../../projects/tools.js";

let _folderService = null;
let _folderRepo = null;

export function setFolderServices(services = {}) {
    if (!services || typeof services !== "object") return;
    if ("folderService" in services) _folderService = services.folderService || null;
    if ("folderRepo" in services) _folderRepo = services.folderRepo || null;
}

export function getFolderRepository() {
    return _folderRepo || folderRepository;
}

export function getFolderService() {
    if (!_folderService) {
        _folderService = new FolderService({
            folderRepo: getFolderRepository(),
            projectRepo: getProjectRepository(),
        });
    }
    return _folderService;
}
