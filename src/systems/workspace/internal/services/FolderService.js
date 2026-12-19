/**
 * System 8: Workspace — FolderService (Internal)
 * @owns System 6: Workspace — folder tree hierarchy, lifecycle, pagination, and validations
 */
import { envConfig, parsePaginationParams } from "#shared";
import {
  hasInFlightMedia,
  areAllWorkflowMediaFailed,
  MediaConflictError,
  deleteAsset,
} from "#media/tools";
import { FolderError } from "../errors.js";
import { getMediaStatusesByWorkflowIds } from "./workflowMediaStatus.js";
import {
  indexById,
  indexChildren,
  wouldCreateCycle,
  wouldExceedDepth,
  depthForNewChild,
  collectDescendantIds,
  getDepth,
} from "./folderTree.js";
import { createFolderQueryPort } from "./folderQuery.js";

export { FolderError };

/**
 * FolderService
 * Domain Service — owns all folder lifecycle operations, tree validation,
 * position calculations, depth limits, cycle prevention, and usable folder resolution.
 */
export class FolderService {
  constructor({
    folderRepo,
    projectRepo = null,
    assetRepo = null,
    trashRepo = null,
    assetService = null,
    workflowService = null,
    mediaRepo = null,
    assetMediaRepo = null,
    workflowMediaRepo = null,
    permanentDeleteWorkflow = null,
    countAssetsByFolder = null,
    countAssetsByFolderIds = null,
    resolveProjectId = null,
    maxDepth = envConfig.folderMaxDepth,
    maxFoldersPerProject = envConfig.folderMaxPerProject,
  } = {}) {
    this.folderRepo = folderRepo;
    this.projectRepo = projectRepo;
    this.assetRepo = assetRepo;
    this.trashRepo = trashRepo;
    this.assetService = assetService || workflowService;
    this.mediaRepo = mediaRepo;
    this.assetMediaRepo = assetMediaRepo || workflowMediaRepo;
    this.permanentDeleteWorkflow = permanentDeleteWorkflow;
    this.countAssetsByFolderFn = typeof countAssetsByFolder === "function" ? countAssetsByFolder : null;
    this.countAssetsByFolderIdsFn = typeof countAssetsByFolderIds === "function" ? countAssetsByFolderIds : null;
    this.resolveProjectIdFn = typeof resolveProjectId === "function" ? resolveProjectId : null;
    this.maxDepth = Number.isFinite(maxDepth) && maxDepth > 0 ? maxDepth : 3;
    this.maxFoldersPerProject =
      Number.isFinite(maxFoldersPerProject) && maxFoldersPerProject > 0
        ? maxFoldersPerProject
        : 50;
    this._folderQuery = createFolderQueryPort({ folderRepo: this.folderRepo });
  }

  /**
   * Normalizes and validates folder name string.
   */
  _validateName(name) {
    if (typeof name !== "string") {
      throw new FolderError("Folder name must be a string", 400, "FOLDER_NAME_INVALID", { param: "name" });
    }
    const trimmed = name.trim();
    if (trimmed.length === 0 || trimmed.length > 100) {
      throw new FolderError(
        "Folder name must be between 1 and 100 characters",
        400,
        "FOLDER_NAME_INVALID",
        { param: "name", details: { max: 100 } }
      );
    }
    return trimmed;
  }

  /**
   * Normalizes and validates folder color string.
   */
  _validateColor(color) {
    if (color === null || color === undefined) return null;
    if (typeof color !== "string") {
      throw new FolderError("Folder color must be a string", 400, "FOLDER_COLOR_INVALID", { param: "color" });
    }
    const trimmed = color.trim();
    if (trimmed.length > 50) {
      throw new FolderError(
        "Folder color cannot exceed 50 characters",
        400,
        "FOLDER_COLOR_INVALID",
        { param: "color", details: { max: 50 } }
      );
    }
    return trimmed;
  }

  /**
   * Normalizes and validates folder description string.
   */
  _validateDescription(description) {
    if (description === null || description === undefined) return null;
    if (typeof description !== "string") {
      throw new FolderError(
        "Folder description must be a string",
        400,
        "FOLDER_DESCRIPTION_INVALID",
        { param: "description" }
      );
    }
    const trimmed = description.trim();
    if (trimmed.length > 2000) {
      throw new FolderError(
        "Folder description cannot exceed 2000 characters",
        400,
        "FOLDER_DESCRIPTION_INVALID",
        { param: "description", details: { max: 2000 } }
      );
    }
    return trimmed;
  }

  /**
   * Maps raw database folder row to canonical /v1 snake_case Folder DTO (zero camelCase mirrors).
   */
  _toFolderDto(folder, assetCount = 0) {
    return {
      id: folder.id,
      project_id: folder.project_id,
      parent_id: folder.parent_id ?? null,
      name: folder.name,
      color: folder.color ?? null,
      description: folder.description ?? null,
      position: folder.position ?? 0,
      asset_count: assetCount,
      created_at: folder.created_at ?? null,
      updated_at: folder.updated_at ?? null,
    };
  }

  async _assertProjectOwned(projectId, userId) {
    if (!this.projectRepo) return;
    if (typeof this.projectRepo.findOwnedProject === "function") {
      const owned = await this.projectRepo.findOwnedProject(projectId, userId);
      if (!owned) {
        throw new FolderError(`Project ${projectId} not found or not owned by user`, 404, "NOT_FOUND");
      }
      return;
    }
    if (typeof this.projectRepo.findByUser === "function") {
      const projects = await this.projectRepo.findByUser(userId, projectId);
      if (!projects || projects.length === 0) {
        throw new FolderError(`Project ${projectId} not found or not owned by user`, 404, "NOT_FOUND");
      }
    }
  }

  async _ensureDefaultProjectId(userId) {
    if (this.resolveProjectIdFn) {
      return this.resolveProjectIdFn({ userId, projectId: "default" });
    }
    if (typeof this.projectRepo?.ensureDefaultProject === "function") {
      const defaultProject = await this.projectRepo.ensureDefaultProject(userId);
      if (defaultProject?.id) return defaultProject.id;
    }
    throw new FolderError(
      "Default project could not be resolved",
      500,
      "WORKSPACE_CONFIGURATION_ERROR"
    );
  }

  async _countActiveAssetsForFolders(folders = [], userId, projectId = null) {
    const folderIds = (folders || []).map((f) => f.id).filter(Boolean);
    if (folderIds.length === 0) return {};

    if (this.countAssetsByFolderIdsFn) {
      return this.countAssetsByFolderIdsFn(folderIds, userId);
    }
    if (typeof this.assetRepo?.countAssetsByFolderIds === "function") {
      return this.assetRepo.countAssetsByFolderIds(folderIds, userId);
    }
    if (typeof this.folderRepo?.countAssetsByFolderIds === "function") {
      return this.folderRepo.countAssetsByFolderIds(folderIds, userId);
    }
    if (projectId) {
      if (this.countAssetsByFolderFn) {
        return this.countAssetsByFolderFn(projectId, userId);
      }
      if (typeof this.assetRepo?.countAssetsByFolder === "function") {
        return this.assetRepo.countAssetsByFolder(projectId, userId);
      }
      if (typeof this.folderRepo?.countAssetsByFolder === "function") {
        return this.folderRepo.countAssetsByFolder(projectId, userId);
      }
    }
    return {};
  }

  /**
   * Retrieves a single owned folder by ID with active asset_count.
   * Throws 404 if missing or foreign.
   */
  async getFolder({ folderId, userId } = {}) {
    if (!userId) {
      throw new FolderError("Authentication required", 401, "UNAUTHORIZED");
    }
    if (!folderId) {
      throw new FolderError("Folder ID is required", 400, "VALIDATION_ERROR", { param: "id" });
    }

    const folder = await this.folderRepo.findOwned(folderId, userId);
    if (!folder) {
      throw new FolderError("Folder not found", 404, "NOT_FOUND");
    }

    const counts = await this._countActiveAssetsForFolders([folder], userId, folder.project_id);
    return this._toFolderDto(folder, counts[folder.id] || 0);
  }

  /**
   * Keyset-paginated /v1 folder list ordered by `position ASC, name ASC, id ASC`.
   * Supports optional `projectId` (`"default"` -> default project; UUID -> owned check or 404; omitted -> user-wide)
   * and optional `parentId` (`"root"` -> root folders; UUID -> children; omitted -> all).
   */
  async listFolders({ userId, projectId = null, parentId = undefined, limit = 50, cursor = null } = {}) {
    if (!userId) {
      throw new FolderError("Authentication required", 401, "UNAUTHORIZED");
    }

    const { limit: parsedLimit, decodedCursor } = parsePaginationParams(
      { limit, cursor },
      { defaultLimit: 50, maxLimit: 100, mode: "folder" }
    );

    const cleanProjectId = typeof projectId === "string" ? projectId.trim() : "";
    let resolvedProjectId = null;

    if (cleanProjectId === "default") {
      resolvedProjectId = await this._ensureDefaultProjectId(userId);
    } else if (cleanProjectId) {
      await this._assertProjectOwned(cleanProjectId, userId);
      resolvedProjectId = cleanProjectId;
    }

    let normalizedParentId = undefined;
    if (parentId === "root" || parentId === null) {
      normalizedParentId = "root";
    } else if (typeof parentId === "string" && parentId.trim().length > 0) {
      normalizedParentId = parentId.trim();
    }

    const { items, hasMore, nextCursor } = await this.folderRepo.listPaginated({
      userId,
      projectId: resolvedProjectId,
      parentId: normalizedParentId,
      limit: parsedLimit,
      decodedCursor,
    });

    const counts = await this._countActiveAssetsForFolders(items, userId, resolvedProjectId);

    return {
      data: (items || []).map((f) => this._toFolderDto(f, counts[f.id] || 0)),
      meta: {
        limit: parsedLimit,
        has_more: Boolean(hasMore),
        next_cursor: hasMore ? (nextCursor ?? null) : null,
      },
    };
  }

  /**
   * Lists all folders in a project with direct asset counts (internal/legacy helper).
   */
  async list({ projectId, userId }) {
    if (!projectId || !userId) {
      throw new FolderError("Project and User ID required", 400, "VALIDATION_ERROR");
    }

    await this._assertProjectOwned(projectId, userId);

    const countByProjectFn = this.countAssetsByFolderFn
      ? () => this.countAssetsByFolderFn(projectId, userId)
      : typeof this.assetRepo?.countAssetsByFolder === "function"
        ? () => this.assetRepo.countAssetsByFolder(projectId, userId)
        : typeof this.folderRepo?.countAssetsByFolder === "function"
          ? () => this.folderRepo.countAssetsByFolder(projectId, userId)
          : async () => ({});

    const [folders, counts] = await Promise.all([
      this.folderRepo.listByProject(projectId, userId),
      countByProjectFn(),
    ]);

    const items = folders.map((f) => this._toFolderDto(f, counts[f.id] || 0));
    return { items };
  }

  /**
   * Creates a new folder.
   * `projectId` is OPTIONAL:
   *   - Explicit UUID: verifies ownership (404 on foreign).
   *   - `"default"`: resolves user's default project via `ensureDefaultProject`.
   *   - Omitted + `parentId` supplied: infers `project_id` from owned parent folder (404 on foreign/missing).
   *   - Omitted + no `parentId`: resolves user's default project via `ensureDefaultProject`.
   */
  async createFolder({ userId, projectId = null, parentId = null, name, color = null, description = null } = {}) {
    if (!userId) {
      throw new FolderError("Authentication required", 401, "UNAUTHORIZED");
    }

    const cleanProjectId = typeof projectId === "string" ? projectId.trim() : "";
    const normalizedParentId = typeof parentId === "string" ? (parentId.trim() || null) : (parentId || null);

    let resolvedProjectId = null;
    if (cleanProjectId && cleanProjectId !== "default") {
      await this._assertProjectOwned(cleanProjectId, userId);
      resolvedProjectId = cleanProjectId;
    } else if (cleanProjectId === "default") {
      resolvedProjectId = await this._ensureDefaultProjectId(userId);
    } else if (normalizedParentId) {
      const ownedParent = await this.folderRepo.findOwned(normalizedParentId, userId);
      if (!ownedParent) {
        throw new FolderError("Parent folder not found", 404, "NOT_FOUND");
      }
      resolvedProjectId = ownedParent.project_id;
    } else {
      resolvedProjectId = await this._ensureDefaultProjectId(userId);
    }

    const resolvedName = (name === undefined || name === null) ? "Untitled collection" : name;
    let cleanName = this._validateName(resolvedName);
    const cleanColor = color !== undefined && color !== null ? this._validateColor(color) : null;
    const cleanDescription = description !== undefined && description !== null ? this._validateDescription(description) : null;

    // Check project total folder limit
    const currentCount = await this.folderRepo.countByProject(resolvedProjectId, userId);
    if (currentCount >= this.maxFoldersPerProject) {
      throw new FolderError(
        `Project cannot exceed ${this.maxFoldersPerProject} folders`,
        400,
        "FOLDER_LIMIT_REACHED",
        { details: { max: this.maxFoldersPerProject, current: currentCount } }
      );
    }

    // Load existing folders for sibling and depth validation
    const existingFolders = await this.folderRepo.listByProject(resolvedProjectId, userId);
    const byId = indexById(existingFolders);

    // If parentId provided, verify it exists and is owned in this project
    if (normalizedParentId) {
      const parentFolder = byId.get(normalizedParentId);
      if (!parentFolder) {
        throw new FolderError("Parent folder not found", 404, "NOT_FOUND");
      }

      // Check depth limit
      const targetDepth = depthForNewChild(byId, normalizedParentId);
      if (targetDepth > this.maxDepth) {
        throw new FolderError(
          `Folder depth cannot exceed ${this.maxDepth}`,
          400,
          "FOLDER_DEPTH_EXCEEDED",
          { details: { max: this.maxDepth } }
        );
      }
    }

    // Check sibling name uniqueness (case-insensitive)
    const siblings = existingFolders.filter(
      (f) => (f.parent_id || null) === normalizedParentId
    );

    // If default name or starts with "Untitled collection", auto-increment if duplicate exists
    if (name === undefined || name === null || cleanName.toLowerCase().startsWith("untitled collection")) {
      let candidate = cleanName;
      let counter = 2;
      while (siblings.some((s) => s.name.toLowerCase() === candidate.toLowerCase())) {
        candidate = `Untitled collection ${counter++}`;
      }
      cleanName = candidate;
    } else {
      const nameLower = cleanName.toLowerCase();
      if (siblings.some((s) => s.name.toLowerCase() === nameLower)) {
        throw new FolderError(
          `Folder name "${cleanName}" already exists in this directory`,
          409,
          "FOLDER_NAME_TAKEN"
        );
      }
    }

    // Calculate position: largest sibling position + 1 (or 0)
    const maxSiblingPos = siblings.reduce(
      (max, s) => (s.position > max ? s.position : max),
      -1
    );
    const position = maxSiblingPos + 1;

    try {
      const created = await this.folderRepo.create({
        projectId: resolvedProjectId,
        userId,
        parentId: normalizedParentId,
        name: cleanName,
        color: cleanColor,
        description: cleanDescription,
        position,
      });

      return this._toFolderDto(created, 0);
    } catch (err) {
      if (err.code === "23505") {
        throw new FolderError(
          `Folder name "${cleanName}" already exists in this directory`,
          409,
          "FOLDER_NAME_TAKEN"
        );
      }
      throw err;
    }
  }

  /**
   * Compatibility alias for `createFolder`.
   */
  async create(params = {}) {
    return this.createFolder(params);
  }

  /**
   * Updates an existing folder (rename, move, reorder, color, description).
   */
  async updateFolder({ folderId, userId, patch = {} } = {}) {
    if (!userId) {
      throw new FolderError("Authentication required", 401, "UNAUTHORIZED");
    }
    if (!folderId) {
      throw new FolderError("Folder ID is required", 400, "VALIDATION_ERROR", { param: "id" });
    }

    const folder = await this.folderRepo.findOwned(folderId, userId);
    if (!folder) {
      throw new FolderError("Folder not found", 404, "NOT_FOUND");
    }

    const cleanPatch = {};

    // 1. Rename validation
    if (patch.name !== undefined) {
      cleanPatch.name = this._validateName(patch.name);
    }

    // 2. Color update
    if (patch.color !== undefined) {
      cleanPatch.color = patch.color === null ? null : this._validateColor(patch.color);
    }

    // 3. Description update
    if (patch.description !== undefined) {
      cleanPatch.description = patch.description === null ? null : this._validateDescription(patch.description);
    }

    // 4. Position reorder
    if (patch.position !== undefined) {
      if (!Number.isInteger(patch.position) || patch.position < 0) {
        throw new FolderError("Position must be a non-negative integer", 400, "VALIDATION_ERROR", { param: "position" });
      }
      cleanPatch.position = patch.position;
    }

    // 5. Move / parent change validation
    const hasParentChange = patch.parentId !== undefined || patch.parent_id !== undefined;
    const targetParentId = hasParentChange
      ? (patch.parentId ?? patch.parent_id ?? null)
      : folder.parent_id;

    if (hasParentChange) {
      cleanPatch.parentId = targetParentId;

      if (targetParentId === folderId) {
        throw new FolderError("Cannot move folder into itself", 400, "FOLDER_CYCLE", { param: "parent_id" });
      }

      const existingFolders = await this.folderRepo.listByProject(folder.project_id, userId);
      const byId = indexById(existingFolders);
      const children = indexChildren(existingFolders);

      if (targetParentId !== null) {
        const parentExists = byId.get(targetParentId);
        if (!parentExists) {
          throw new FolderError("Target parent folder not found", 404, "NOT_FOUND");
        }
      }

      // Check cycles
      if (wouldCreateCycle(byId, folderId, targetParentId)) {
        throw new FolderError(
          "Moving folder would create a parent-child cycle",
          400,
          "FOLDER_CYCLE",
          { param: "parent_id" }
        );
      }

      // Check depth
      if (wouldExceedDepth(byId, children, folderId, targetParentId, this.maxDepth)) {
        throw new FolderError(
          `Moving folder exceeds maximum allowed depth of ${this.maxDepth}`,
          400,
          "FOLDER_DEPTH_EXCEEDED",
          { param: "parent_id", details: { max: this.maxDepth } }
        );
      }
    }

    // 6. Sibling uniqueness check under target parent
    if (cleanPatch.name !== undefined || hasParentChange) {
      const existingFolders = await this.folderRepo.listByProject(folder.project_id, userId);
      const effectiveName = cleanPatch.name || folder.name;
      const effectiveParent = targetParentId || null;
      const nameLower = effectiveName.toLowerCase();

      const conflictingSibling = existingFolders.find(
        (f) =>
          f.id !== folderId &&
          (f.parent_id || null) === effectiveParent &&
          f.name.toLowerCase() === nameLower
      );

      if (conflictingSibling) {
        throw new FolderError(
          `Folder name "${effectiveName}" already exists in the target directory`,
          409,
          "FOLDER_NAME_TAKEN"
        );
      }
    }

    try {
      const updated = await this.folderRepo.updateOwned(folderId, userId, cleanPatch);
      if (!updated) {
        throw new FolderError("Folder not found", 404, "NOT_FOUND");
      }
      const counts = await this._countActiveAssetsForFolders([updated], userId, updated.project_id);
      return this._toFolderDto(updated, counts[updated.id] || 0);
    } catch (err) {
      if (err.code === "23505") {
        throw new FolderError(
          "Folder name already exists in target directory",
          409,
          "FOLDER_NAME_TAKEN"
        );
      }
      throw err;
    }
  }

  /**
   * Compatibility alias for `updateFolder`.
   */
  async update(params = {}) {
    return this.updateFolder(params);
  }

  async _deleteFolderTree({ folderId, userId }) {
    if (!userId) {
      throw new FolderError("Authentication required", 401, "UNAUTHORIZED");
    }
    if (!folderId) {
      throw new FolderError("Folder ID is required", 400, "VALIDATION_ERROR", { param: "id" });
    }

    const folder = await this.folderRepo.findOwned(folderId, userId);
    if (!folder) {
      throw new FolderError("Folder not found", 404, "NOT_FOUND");
    }

    const projectFolders = await this.folderRepo.listByProject(folder.project_id, userId);
    const byId = indexById(projectFolders);
    const children = indexChildren(projectFolders);
    const treeIds = [...collectDescendantIds(children, folderId)];
    let trashedAssetCount = 0;

    const listOwnedAssetsInFolders =
      typeof this.assetService?.listOwnedAssetIdsInFolders === "function"
        ? (params) => this.assetService.listOwnedAssetIdsInFolders(params)
        : typeof this.assetService?.listOwnedWorkflowIdsInFolders === "function"
          ? (params) => this.assetService.listOwnedWorkflowIdsInFolders(params)
          : null;

    if (listOwnedAssetsInFolders) {
      // 1. Collect and verify ownership of ALL assets in the folder tree before any mutation.
      const ownedWorkflowIds = await listOwnedAssetsInFolders({
        folderIds: treeIds,
        userId,
        projectId: folder.project_id,
      });

      if (ownedWorkflowIds.length > 0) {
        // 1b. Inspect media statuses upfront (before any mutations):
        //     - Reject with 409 MEDIA_PROCESSING if any asset has in-flight media
        //     - Partition failed-only assets for direct permanent delete (never trashed)
        const mediaStatusMap = await getMediaStatusesByWorkflowIds({
          workflowIds: ownedWorkflowIds,
          mediaRepo: this.mediaRepo || this.assetService?.db?.media || null,
          assetMediaRepo: this.assetMediaRepo || this.assetService?.db?.assetMedia || this.assetService?.db?.workflowMedia || null,
        });

        const inFlightWorkflowIds = ownedWorkflowIds.filter((wfId) =>
          hasInFlightMedia(mediaStatusMap.get(wfId))
        );
        if (inFlightWorkflowIds.length > 0) {
          throw new MediaConflictError("Cannot delete folder while media is still processing", {
            context: { folderId, workflowIds: inFlightWorkflowIds },
          });
        }

        const failedOnlyWorkflowIds = ownedWorkflowIds.filter((wfId) =>
          areAllWorkflowMediaFailed(mediaStatusMap.get(wfId))
        );
        const failedOnlySet = new Set(failedOnlyWorkflowIds);
        const trashableWorkflowIds = ownedWorkflowIds.filter((wfId) => !failedOnlySet.has(wfId));

        // 1c. Pre-flight collaborator checks upfront before ANY DB mutation (all-or-nothing atomicity)
        const deleteAssetFn =
          typeof this.permanentDeleteWorkflow === "function"
            ? this.permanentDeleteWorkflow
            : typeof this.assetService?.deleteAsset === "function"
              ? ({ assetId, userId: ownerUserId }) =>
                  deleteAsset({ assetId, userId: ownerUserId, assetService: this.assetService })
              : typeof this.assetService?.deleteWorkflow === "function"
                ? (params) => this.assetService.deleteWorkflow(params)
                : null;

        const unlinkAssetsFromFoldersFn =
          typeof this.assetService?.unlinkAssetsFromFolders === "function"
            ? (params) => this.assetService.unlinkAssetsFromFolders(params)
            : typeof this.assetService?.unlinkWorkflowsFromFolders === "function"
              ? (params) => this.assetService.unlinkWorkflowsFromFolders(params)
              : null;

        const softDeleteStore = this.assetRepo || this.trashRepo;

        if (trashableWorkflowIds.length > 0) {
          if (!softDeleteStore) {
            throw new FolderError(
              "Asset soft-delete repository is required to delete non-empty folders",
              500,
              "TRASH_REPO_UNAVAILABLE"
            );
          }
          if (!unlinkAssetsFromFoldersFn) {
            throw new FolderError(
              "Workflow unlinking service is unavailable",
              500,
              "WORKFLOW_UNLINK_UNAVAILABLE"
            );
          }
        }

        if (failedOnlyWorkflowIds.length > 0 && !deleteAssetFn) {
          throw new FolderError(
            "Workflow deletion service is unavailable",
            500,
            "WORKFLOW_DELETE_UNAVAILABLE"
          );
        }

        if (trashableWorkflowIds.length > 0) {
          // 2. Idempotently soft-delete non-failed assets in treeIds (sets deleted_at WHERE deleted_at IS NULL).
          //    Already-trashed assets stay in Trash with their original deleted_at preserved.
          if (typeof softDeleteStore.softDeleteAssets === "function") {
            await softDeleteStore.softDeleteAssets({
              assetIds: trashableWorkflowIds,
              workflowIds: trashableWorkflowIds,
              userId,
            });
          } else if (typeof softDeleteStore.insertManyIfAbsent === "function") {
            await softDeleteStore.insertManyIfAbsent({
              assetIds: trashableWorkflowIds,
              workflowIds: trashableWorkflowIds,
              userId,
              deletedBy: userId,
            });
          } else if (typeof softDeleteStore.insertIfAbsent === "function") {
            for (const workflowId of trashableWorkflowIds) {
              await softDeleteStore.insertIfAbsent({
                assetId: workflowId,
                workflowId,
                userId,
                deletedBy: userId,
              });
            }
          }

          // 3. Unlink trashed assets from deleted folders (SET folder_id = NULL) before removing folders.
          await unlinkAssetsFromFoldersFn({
            assetIds: trashableWorkflowIds,
            workflowIds: trashableWorkflowIds,
            folderIds: treeIds,
            userId,
            projectId: folder.project_id,
          });
          trashedAssetCount = trashableWorkflowIds.length;
        }

        // 3b. Permanently delete failed-only assets directly (via canonical owner when wired, bypassing trash)
        //     before removing folders.
        if (failedOnlyWorkflowIds.length > 0) {
          for (const assetId of failedOnlyWorkflowIds) {
            await deleteAssetFn({ assetId, workflowId: assetId, userId });
          }
        }
      }
    }

    // 4. Permanently delete folders deepest-first.
    const deepestFirst = treeIds
      .slice()
      .sort((a, b) => getDepth(byId, b) - getDepth(byId, a));

    try {
      for (const id of deepestFirst) {
        const deleted = await this.folderRepo.deleteOwned(id, userId);
        if (!deleted && id === folderId) {
          throw new FolderError("Folder not found", 404, "NOT_FOUND");
        }
      }
      return {
        id: folderId,
        deleted: true,
        deleted_folder_count: deepestFirst.length,
        trashed_asset_count: trashedAssetCount,
      };
    } catch (err) {
      if (err instanceof FolderError) throw err;
      if (err.code === "23503") {
        throw new FolderError(
          "Cannot delete folder that still has dependent rows",
          409,
          "FOLDER_NOT_EMPTY"
        );
      }
      throw err;
    }
  }

  /**
   * Permanently deletes a folder and every descendant subfolder after
   * idempotently moving all contained assets to Trash and clearing their folder_id.
   * Returns a canonical /v1 delete receipt.
   */
  async deleteFolder({ folderId, userId } = {}) {
    return this._deleteFolderTree({ folderId, userId });
  }

  /**
   * Compatibility alias returning `true` on successful subtree deletion.
   */
  async remove({ folderId, userId } = {}) {
    await this._deleteFolderTree({ folderId, userId });
    return true;
  }

  /**
   * Validates that a folder exists, belongs to the user, and belongs to the specified project.
   */
  async assertFolderUsable(folderId, userId, projectId) {
    return this._folderQuery.assertFolderUsable(folderId, userId, projectId);
  }

  /**
   * Validates that a folderId is a valid UUID and usable within a project.
   */
  async validateAndAssertUsable(folderId, userId, projectId) {
    return this._folderQuery.validateAndAssertUsable(folderId, userId, projectId);
  }

  /**
   * Resolves a folder ID plus every descendant folder ID in the same project.
   */
  async getSubtreeFolderIds({ folderId, projectId, userId } = {}) {
    return this._folderQuery.getSubtreeFolderIds({ folderId, projectId, userId });
  }
}
export default FolderService;
