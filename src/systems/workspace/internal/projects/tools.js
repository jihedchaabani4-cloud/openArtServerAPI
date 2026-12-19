/**
 * Projects Peer Module — Internal Black-Box Entrypoint (Layer 1)
 */
import { ProjectRepository, projectRepository } from "./db/ProjectRepository.js";
import { ProjectService, toProjectDto } from "./services/ProjectService.js";
import {
    setProjectServices,
    getProjectService,
    getProjectRepository,
} from "./services/serviceAccessor.js";
import {
    WorkspaceValidationError,
    WorkspaceNotFoundError,
} from "../errors.js";

export function configureProjects(services = {}) {
    setProjectServices(services);
}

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

export async function resolveProjectId({ userId, projectId = null, folderId = null } = {}) {
    if (!userId) {
        throw new WorkspaceValidationError("User ID is required to resolve project ID", {
            field: "user_id",
        });
    }
    return getProjectService().resolveProjectId({ userId, projectId, folderId });
}

export async function assertProjectAccess({ userId, projectId } = {}) {
    if (!userId) {
        throw new WorkspaceValidationError("User ID is required for project access assertion");
    }
    if (!projectId) {
        throw new WorkspaceValidationError("Project ID is required for project access assertion");
    }

    const repo = getProjectRepository();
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

export {
    ProjectRepository,
    projectRepository,
    ProjectService,
    toProjectDto,
    getProjectService,
    getProjectRepository,
};
