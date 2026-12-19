/**
 * Projects Peer Module — Internal Service Accessor
 */
import { ProjectService } from "./ProjectService.js";
import { projectRepository } from "../db/ProjectRepository.js";

let _projectService = null;
let _projectRepo = null;

export function setProjectServices(services = {}) {
    if (!services || typeof services !== "object") return;
    if ("projectService" in services) _projectService = services.projectService || null;
    if ("projectRepo" in services) _projectRepo = services.projectRepo || null;
}

export function getProjectRepository() {
    return _projectRepo || projectRepository;
}

export function getProjectService() {
    if (!_projectService) {
        _projectService = new ProjectService({
            projectRepo: getProjectRepository(),
        });
    }
    return _projectService;
}
