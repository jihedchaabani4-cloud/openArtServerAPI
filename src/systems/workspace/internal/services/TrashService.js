/**
 * TrashService
 * @owns System 8: Workspace — Workflow trash lifecycle (move to trash, permanent delete dispatch, bulk delete, and restore)
 *
 * Public methods:
 *   - requestDelete({ kind, id, userId, req })
 *   - requestDeleteMany({ ids, userId, req })
 *   - bulkDeleteWorkspace({ userId, folder_ids, workflow_ids, character_ids, element_ids, ... })
 *   - deleteTrashed({ userId, workflow_ids, all, project_id, ... })
 *   - restore({ workflowId, userId })
 *   - restoreAll({ userId, projectId, workflowIds })
 */

import { randomUUID } from "node:crypto";
import {
    crudOperationLog,
    CrudServiceError,
    envConfig,
    clampBulkDeleteConcurrency,
    runWithConcurrency,
    parsePaginationParams,
} from "#shared";
import { assertOwns } from "#identity/tools";
import {
    hasInFlightMedia,
    areAllWorkflowMediaFailed,
    MediaConflictError,
    deleteAsset,
    deleteCharacter,
    deleteElement,
} from "#media/tools";
import { projectRepository } from "../db/ProjectRepository.js";
import { getMediaStatusesByWorkflowIds } from "./workflowMediaStatus.js";
import { WorkspaceError } from "../errors.js";
import {
    indexById,
    indexChildren,
    collectDescendantIds,
    getDepth,
} from "./folderTree.js";

const BULK_DELETE_MAX_ITEMS = 100;

function cleanWorkflowId(rawId) {
    return String(rawId || "").replace(/^(?:workflows|assets)\//, "").trim();
}

function normalizeWorkflowIds(ids = []) {
    return [...new Set((ids || []).map(cleanWorkflowId).filter(Boolean))];
}

function parseStrictIdArray(rawSnake, rawCamel, fieldName, { stripWorkflowPrefix = false, traceId, operation } = {}) {
    const rawValues = [];

    for (const [label, value] of [[fieldName, rawSnake], [`${fieldName} (camelCase)`, rawCamel]]) {
        if (value === undefined) continue;
        if (!Array.isArray(value)) {
            throw new CrudServiceError(`${label} must be an array of non-empty strings`, {
                statusCode: 400,
                errorCode: "VALIDATION_ERROR",
                traceId,
                operation,
            });
        }
        for (const item of value) {
            if (typeof item !== "string") {
                throw new CrudServiceError(`${label} entries must be non-empty strings`, {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation,
                });
            }
            const trimmed = stripWorkflowPrefix ? cleanWorkflowId(item) : item.trim();
            if (!trimmed) {
                throw new CrudServiceError(`${label} entries must be non-empty strings`, {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation,
                });
            }
            rawValues.push(trimmed);
        }
    }

    return {
        rawCount: rawValues.length,
        uniqueIds: [...new Set(rawValues)],
    };
}

function buildEmptyDeleteResult(workflowId, extra = {}) {
    return {
        assetId: workflowId,
        workflowId,
        unlinkedMediaCount: 0,
        deletedOrphanCount: 0,
        deletedMediaCount: 0,
        storageFailures: [],
        ...extra,
    };
}

export class TrashService {
    constructor({
        db,
        assetService = null,
        workflowService = null,
        elementService,
        characterService,
        authService = null,
        deleteCharacter: deleteCharacterHandler = null,
        deleteElement: deleteElementHandler = null,
    } = {}) {
        const resolvedAssetService = assetService || workflowService;
        if (!db?.assets && !db?.workflows && !db?.trash) {
            throw new WorkspaceError("WORKSPACE_CONFIGURATION_ERROR", "TrashService requires db.assets (AssetRepository) for soft-delete lifecycle", { statusCode: 500 });
        }
        if (!resolvedAssetService) {
            throw new WorkspaceError("WORKSPACE_CONFIGURATION_ERROR", "TrashService requires assetService", { statusCode: 500 });
        }
        if (!elementService) {
            throw new WorkspaceError("WORKSPACE_CONFIGURATION_ERROR", "TrashService requires elementService", { statusCode: 500 });
        }
        if (!characterService) {
            throw new WorkspaceError("WORKSPACE_CONFIGURATION_ERROR", "TrashService requires characterService", { statusCode: 500 });
        }

        this.db = db;
        this.assetService = resolvedAssetService;
        this.elementService = elementService;
        this.characterService = characterService;
        this.authService = authService || resolvedAssetService.authService;
        this.deleteCharacterHandler = typeof deleteCharacterHandler === "function" ? deleteCharacterHandler : null;
        this.deleteElementHandler = typeof deleteElementHandler === "function" ? deleteElementHandler : null;
    }

    async _verifyAssetOwnership(assetId, userId, req = null) {
        if (typeof this.authService?.verifyAssetOwnership === "function") {
            return this.authService.verifyAssetOwnership(assetId, userId, req);
        }
        if (typeof this.authService?.verifyWorkflowOwnership === "function") {
            return this.authService.verifyWorkflowOwnership(assetId, userId, req);
        }
        try {
            const owned = await assertOwns("asset", assetId, userId);
            return Boolean(owned);
        } catch (err) {
            if (err?.statusCode === 404 || err?.statusCode === 403) return false;
            throw err;
        }
    }

    async _verifyAssetOwnershipBulk(assetIds, userId, req = null) {
        if (typeof this.authService?.verifyAssetOwnershipBulk === "function") {
            return this.authService.verifyAssetOwnershipBulk(assetIds, userId, req);
        }
        if (typeof this.authService?.verifyWorkflowOwnershipBulk === "function") {
            return this.authService.verifyWorkflowOwnershipBulk(assetIds, userId, req);
        }
        const owned = [];
        for (const id of assetIds || []) {
            const ok = await this._verifyAssetOwnership(id, userId, req);
            if (!ok) return null;
            owned.push(id);
        }
        return owned;
    }

    async _resolveOptionalProjectId(projectId, userId, { traceId, operation } = {}) {
        if (projectId === undefined || projectId === null || projectId === "") {
            return null;
        }
        if (typeof projectId !== "string" || !projectId.trim()) {
            throw new CrudServiceError("project_id must be a non-empty string", {
                statusCode: 400,
                errorCode: "INVALID_PARAMETER",
                param: "project_id",
                traceId,
                operation,
            });
        }
        const clean = projectId.trim();
        if (clean === "default") {
            const repo =
                typeof this.db?.projects?.ensureDefaultProject === "function"
                    ? this.db.projects
                    : projectRepository;
            const defaultProject = await repo.ensureDefaultProject(userId);
            if (!defaultProject?.id) {
                throw new WorkspaceError(
                    "DEFAULT_PROJECT_RESOLUTION_FAILED",
                    "Failed to resolve default project.",
                    { statusCode: 500 }
                );
            }
            return defaultProject.id;
        }

        if (typeof this.db?.projects?.findOwnedProject === "function") {
            const owned = await this.db.projects.findOwnedProject(clean, userId);
            if (!owned) {
                throw new CrudServiceError("Project not found", {
                    statusCode: 404,
                    errorCode: "PROJECT_NOT_FOUND",
                    traceId,
                    operation,
                });
            }
            return clean;
        }
        if (typeof this.db?.projects?.findByUser === "function") {
            const matches = await this.db.projects.findByUser(userId, clean);
            if (!matches || matches.length === 0) {
                throw new CrudServiceError("Project not found", {
                    statusCode: 404,
                    errorCode: "PROJECT_NOT_FOUND",
                    traceId,
                    operation,
                });
            }
            return clean;
        }

        await assertOwns("project", clean, userId);
        return clean;
    }

    async _deleteAssetDirectly({ assetId, userId, req = null }) {
        if (typeof this.assetService?.deleteAsset === "function") {
            return deleteAsset({ assetId, userId, assetService: this.assetService });
        }
        return this.assetService.deleteWorkflow({ assetId, workflowId: assetId, userId, req });
    }

    async _deleteCharacterDirectly({ characterId, userId, req = null }) {
        if (this.deleteCharacterHandler) {
            return this.deleteCharacterHandler({ characterId, userId, req });
        }
        return deleteCharacter({ characterId, userId, characterService: this.characterService });
    }

    async _deleteElementDirectly({ elementId, userId }) {
        if (this.deleteElementHandler) {
            return this.deleteElementHandler({ elementId, userId });
        }
        return deleteElement({ elementId, userId, elementService: this.elementService });
    }

    async _resolveOwnedWorkflowTarget({ kind, id, userId, req, traceId }) {
        if (kind === "workflow" || kind === "asset") {
            const cleanId = cleanWorkflowId(id);
            if (!cleanId) {
                throw new CrudServiceError("assetId/workflowId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "requestDelete",
                });
            }
            const isOwned = await this._verifyAssetOwnership(cleanId, userId, req);
            if (!isOwned) {
                throw new CrudServiceError("Workflow not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "requestDelete",
                });
            }
            return { workflowId: cleanId, entityKind: null, entityId: null };
        }

        if (kind === "element") {
            if (!id) {
                throw new CrudServiceError("elementId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "requestDelete",
                });
            }
            const owned = await assertOwns("element", id, userId);
            const targetId = (owned && typeof owned === "object" && owned.id) ? owned.id : id;
            return { workflowId: null, entityKind: "element", entityId: targetId };
        }

        if (kind === "character") {
            if (!id) {
                throw new CrudServiceError("characterId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "requestDelete",
                });
            }
            const owned = await assertOwns("character", id, userId);
            const targetId = (owned && typeof owned === "object" && owned.id) ? owned.id : id;
            return { workflowId: null, entityKind: "character", entityId: targetId };
        }

        throw new CrudServiceError(`Unsupported delete kind: ${kind}`, {
            statusCode: 400,
            errorCode: "VALIDATION_ERROR",
            traceId,
            operation: "requestDelete",
        });
    }

    async permanentlyDeleteByWorkflowOwner({ assetId, workflowId, userId, req = null }) {
        return this._deleteAssetDirectly({ assetId: assetId || workflowId, userId, req });
    }

    _getAssetRepo() {
        return this.db?.assets || this.db?.workflows || null;
    }

    async _softDeleteOne({ assetId, userId }) {
        const assetRepo = this._getAssetRepo();
        if (assetRepo && typeof assetRepo.softDeleteAsset === "function") {
            return assetRepo.softDeleteAsset({ assetId, workflowId: assetId, userId });
        }
        if (assetRepo && typeof assetRepo.softDeleteAssets === "function") {
            const rows = await assetRepo.softDeleteAssets({ assetIds: [assetId], workflowIds: [assetId], userId });
            return rows?.[0] || null;
        }
        if (this.db?.trash && typeof this.db.trash.insertIfAbsent === "function") {
            return this.db.trash.insertIfAbsent({ assetId, workflowId: assetId, userId, deletedBy: userId });
        }
        return null;
    }

    async _softDeleteMany({ assetIds, userId }) {
        const assetRepo = this._getAssetRepo();
        if (assetRepo && typeof assetRepo.softDeleteAssets === "function") {
            return assetRepo.softDeleteAssets({ assetIds, workflowIds: assetIds, userId });
        }
        if (assetRepo && typeof assetRepo.softDeleteAsset === "function") {
            const rows = [];
            for (const id of assetIds) {
                const row = await assetRepo.softDeleteAsset({ assetId: id, workflowId: id, userId });
                if (row) rows.push(row);
            }
            return rows;
        }
        if (this.db?.trash && typeof this.db.trash.insertManyIfAbsent === "function") {
            return this.db.trash.insertManyIfAbsent({ assetIds, workflowIds: assetIds, userId, deletedBy: userId });
        }
        if (this.db?.trash && typeof this.db.trash.insertIfAbsent === "function") {
            const rows = [];
            for (const id of assetIds) {
                const row = await this.db.trash.insertIfAbsent({ assetId: id, workflowId: id, userId, deletedBy: userId });
                if (row) rows.push(row);
            }
            return rows;
        }
        return [];
    }

    async _restoreOne({ assetId, userId }) {
        const assetRepo = this._getAssetRepo();
        if (assetRepo && typeof assetRepo.restoreAsset === "function") {
            return assetRepo.restoreAsset({ assetId, workflowId: assetId, userId });
        }
        if (this.db?.trash && typeof this.db.trash.deleteByWorkflowAndUser === "function") {
            return this.db.trash.deleteByWorkflowAndUser({ assetId, workflowId: assetId, userId });
        }
        return null;
    }

    async _restoreMany({ assetIds, userId }) {
        const assetRepo = this._getAssetRepo();
        if (assetRepo && typeof assetRepo.restoreAssets === "function") {
            return assetRepo.restoreAssets({ assetIds, workflowIds: assetIds, userId });
        }
        if (this.db?.trash && typeof this.db.trash.deleteManyByUser === "function") {
            return this.db.trash.deleteManyByUser({ userId, assetIds, workflowIds: assetIds });
        }
        return [];
    }

    async _findUserTrashedWorkflowIds({ userId, workflowIds = null } = {}) {
        const assetRepo = this._getAssetRepo();
        if (assetRepo && typeof assetRepo.findTrashedAssetIds === "function") {
            return assetRepo.findTrashedAssetIds({ userId, assetIds: workflowIds, workflowIds });
        }
        if (this.db?.trash && typeof this.db.trash.findTrashedWorkflowIds === "function") {
            return this.db.trash.findTrashedWorkflowIds({ userId, assetIds: workflowIds, workflowIds });
        }
        if (this.db?.trash && typeof this.db.trash.listWorkflowIds === "function") {
            return this.db.trash.listWorkflowIds({ userId, assetIds: workflowIds, workflowIds });
        }
        return [];
    }

    async _getMediaStatusesByWorkflowIds(workflowIds = []) {
        return getMediaStatusesByWorkflowIds({
            assetIds: workflowIds,
            workflowIds,
            mediaRepo: this.db?.media || null,
            assetMediaRepo: this.db?.assetMedia || this.db?.workflowMedia || null,
        });
    }

    /**
     * Explicit-intent unified Workspace Bulk Delete (Move-to-Trash).
     * Never permanently deletes active or already-trashed workflows.
     * Permanently deletes selected folder subtrees deepest-first (after moving contained workflows to Trash
     * and clearing folder_id = NULL) and directly deletes orphan Characters/Elements (workflow_id == null).
     */
    async bulkDeleteWorkspace({
        userId,
        folder_ids,
        folderIds,
        asset_ids,
        assetIds,
        workflow_ids,
        workflowIds,
        character_ids,
        characterIds,
        element_ids,
        elementIds,
        concurrency,
        req = null,
    } = {}) {
        const traceId = randomUUID();
        const start = Date.now();
        const operation = "workspace.bulkDelete";

        try {
            if (!userId) {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation,
                });
            }

            const foldersParsed = parseStrictIdArray(folder_ids, folderIds, "folder_ids", { traceId, operation });
            const assetsParsed = parseStrictIdArray(asset_ids, assetIds, "asset_ids", {
                stripWorkflowPrefix: true,
                traceId,
                operation,
            });
            const legacyWorkflowsParsed = parseStrictIdArray(workflow_ids, workflowIds, "workflow_ids", {
                stripWorkflowPrefix: true,
                traceId,
                operation,
            });
            const workflowsParsed = {
                rawCount: assetsParsed.rawCount + legacyWorkflowsParsed.rawCount,
                uniqueIds: [...new Set([...assetsParsed.uniqueIds, ...legacyWorkflowsParsed.uniqueIds])],
            };
            const charactersParsed = parseStrictIdArray(character_ids, characterIds, "character_ids", { traceId, operation });
            const elementsParsed = parseStrictIdArray(element_ids, elementIds, "element_ids", { traceId, operation });

            const totalInputCount =
                foldersParsed.rawCount +
                workflowsParsed.rawCount +
                charactersParsed.rawCount +
                elementsParsed.rawCount;

            if (totalInputCount === 0) {
                throw new CrudServiceError(
                    "At least one ID in folder_ids, asset_ids, workflow_ids, character_ids, or element_ids is required",
                    {
                        statusCode: 400,
                        errorCode: "VALIDATION_ERROR",
                        traceId,
                        operation,
                    }
                );
            }

            if (totalInputCount > BULK_DELETE_MAX_ITEMS) {
                throw new CrudServiceError(
                    `Bulk delete cannot exceed ${BULK_DELETE_MAX_ITEMS} total input IDs per request`,
                    {
                        statusCode: 400,
                        errorCode: "VALIDATION_ERROR",
                        traceId,
                        operation,
                    }
                );
            }

            // ── Phase 1: All-or-nothing upfront ownership & existence validation (ZERO mutations) ──

            const allWorkflowIdsSet = new Set();
            const standaloneCharacterIdsSet = new Set();
            const standaloneElementIdsSet = new Set();
            const projectFolderPlans = [];

            // 1a. Folders: verify ownership, group by project_id, load project folders once, expand subtrees
            if (foldersParsed.uniqueIds.length > 0) {
                if (!this.db.folders?.findOwned || !this.db.folders?.listByProject) {
                    throw new CrudServiceError("Folder repository is unavailable", {
                        statusCode: 500,
                        errorCode: "FOLDER_REPO_UNAVAILABLE",
                        traceId,
                        operation,
                    });
                }

                const foldersByProject = new Map();
                for (const folderId of foldersParsed.uniqueIds) {
                    const folder = await this.db.folders.findOwned(folderId, userId);
                    if (!folder) {
                        throw new CrudServiceError("Folder not found", {
                            statusCode: 404,
                            errorCode: "NOT_FOUND",
                            traceId,
                            operation,
                        });
                    }
                    const projectId = folder.project_id;
                    if (!foldersByProject.has(projectId)) {
                        foldersByProject.set(projectId, []);
                    }
                    foldersByProject.get(projectId).push(folder);
                }

                for (const [projectId, ownedFolders] of foldersByProject.entries()) {
                    const projectFolders = await this.db.folders.listByProject(projectId, userId);
                    const byId = indexById(projectFolders);
                    const children = indexChildren(projectFolders);
                    const uniqueTreeIdsSet = new Set();

                    for (const folder of ownedFolders) {
                        for (const descId of collectDescendantIds(children, folder.id)) {
                            uniqueTreeIdsSet.add(descId);
                        }
                    }

                    const uniqueTreeIds = [...uniqueTreeIdsSet];
                    let ownedFolderWorkflowIds = [];

                    const listOwnedAssetsInFolders =
                        typeof this.assetService?.listOwnedAssetIdsInFolders === "function"
                            ? (params) => this.assetService.listOwnedAssetIdsInFolders(params)
                            : typeof this.assetService?.listOwnedWorkflowIdsInFolders === "function"
                                ? (params) => this.assetService.listOwnedWorkflowIdsInFolders(params)
                                : null;

                    if (listOwnedAssetsInFolders) {
                        ownedFolderWorkflowIds = await listOwnedAssetsInFolders({
                            folderIds: uniqueTreeIds,
                            userId,
                            projectId,
                            req,
                        });
                        for (const wfId of ownedFolderWorkflowIds) {
                            allWorkflowIdsSet.add(wfId);
                        }
                    }

                    projectFolderPlans.push({
                        projectId,
                        byId,
                        uniqueTreeIds,
                        workflowIds: ownedFolderWorkflowIds,
                    });
                }
            }

            // 1b. Explicit workflow_ids: verify bulk ownership upfront
            if (workflowsParsed.uniqueIds.length > 0) {
                const ownedWorkflowIds = await this._verifyAssetOwnershipBulk(
                    workflowsParsed.uniqueIds,
                    userId,
                    req
                );
                if (!ownedWorkflowIds || ownedWorkflowIds.length !== workflowsParsed.uniqueIds.length) {
                    throw new CrudServiceError("Workflow not found", {
                        statusCode: 404,
                        errorCode: "NOT_FOUND",
                        traceId,
                        operation,
                    });
                }
                for (const wfId of ownedWorkflowIds) {
                    allWorkflowIdsSet.add(wfId);
                }
            }

            // 1c. Explicit character_ids: verify ownership (standalone decoupled entities — never enter public.trash)
            for (const charId of charactersParsed.uniqueIds) {
                const ownedChar = await assertOwns("character", charId, userId);
                const targetId = (ownedChar && typeof ownedChar === "object" && ownedChar.id) ? ownedChar.id : charId;
                standaloneCharacterIdsSet.add(targetId);
            }

            // 1d. Explicit element_ids: verify ownership (standalone decoupled entities — never enter public.trash)
            for (const elemId of elementsParsed.uniqueIds) {
                const ownedElem = await assertOwns("element", elemId, userId);
                const targetId = (ownedElem && typeof ownedElem === "object" && ownedElem.id) ? ownedElem.id : elemId;
                standaloneElementIdsSet.add(targetId);
            }

            // 1e. Inspect media statuses for all targeted workflows & entities upfront (ZERO mutations if any is in-flight)
            const uniqueWorkflowIds = [...allWorkflowIdsSet];
            const mediaStatusMap = await this._getMediaStatusesByWorkflowIds(uniqueWorkflowIds);
            const inFlightWorkflowIds = uniqueWorkflowIds.filter((wfId) =>
                hasInFlightMedia(mediaStatusMap.get(wfId))
            );
            if (inFlightWorkflowIds.length > 0) {
                throw new MediaConflictError("Cannot delete while media is still processing", {
                    context: { workflowIds: inFlightWorkflowIds, operation },
                });
            }

            const normalizeEntityMediaStatuses = (rows = []) =>
                (Array.isArray(rows) ? rows : []).map((row) => {
                    if (row && row.status === undefined && row.media) {
                        return Array.isArray(row.media) ? row.media[0] : row.media;
                    }
                    return row;
                });

            const standaloneCharIds = [...standaloneCharacterIdsSet];
            if (standaloneCharIds.length > 0 && typeof this.db?.characterMedia?.findByCharacterIds === "function") {
                const charMediaRows = await this.db.characterMedia.findByCharacterIds(standaloneCharIds);
                if (hasInFlightMedia(normalizeEntityMediaStatuses(charMediaRows))) {
                    throw new MediaConflictError("Cannot delete while media is still processing", {
                        context: { characterIds: standaloneCharIds, operation },
                    });
                }
            }

            const standaloneElemIds = [...standaloneElementIdsSet];
            if (standaloneElemIds.length > 0 && typeof this.db?.elementMedia?.findByElementIds === "function") {
                const elemMediaRows = await this.db.elementMedia.findByElementIds(standaloneElemIds);
                if (hasInFlightMedia(normalizeEntityMediaStatuses(elemMediaRows))) {
                    throw new MediaConflictError("Cannot delete while media is still processing", {
                        context: { elementIds: standaloneElemIds, operation },
                    });
                }
            }

            const failedOnlyWorkflowIds = uniqueWorkflowIds.filter((wfId) =>
                areAllWorkflowMediaFailed(mediaStatusMap.get(wfId))
            );
            const failedOnlySet = new Set(failedOnlyWorkflowIds);
            const trashableWorkflowIds = uniqueWorkflowIds.filter((wfId) => !failedOnlySet.has(wfId));

            // ── Phase 2: Safe mutation sequence ──

            let trashedWorkflowIds = [];
            let alreadyTrashedWorkflowIds = [];

            // 2. Idempotently soft-delete trashable assets (sets deleted_at WHERE deleted_at IS NULL)
            if (trashableWorkflowIds.length > 0) {
                const insertedRows = await this._softDeleteMany({
                    assetIds: trashableWorkflowIds,
                    userId,
                });

                const newlyTrashedSet = new Set(
                    (insertedRows || []).map((row) => row?.asset_id || row?.workflow_id || row?.id).filter(Boolean)
                );
                trashedWorkflowIds = trashableWorkflowIds.filter((id) => newlyTrashedSet.has(id));
                alreadyTrashedWorkflowIds = trashableWorkflowIds.filter((id) => !newlyTrashedSet.has(id));
            }

            // 3. Unlink assets in deleted folder subtrees (folder_id = NULL) before folder deletion
            const unlinkAssetsFromFolders =
                typeof this.assetService?.unlinkAssetsFromFolders === "function"
                    ? (params) => this.assetService.unlinkAssetsFromFolders(params)
                    : typeof this.assetService?.unlinkWorkflowsFromFolders === "function"
                        ? (params) => this.assetService.unlinkWorkflowsFromFolders(params)
                        : null;

            for (const plan of projectFolderPlans) {
                if (plan.workflowIds.length > 0) {
                    if (!unlinkAssetsFromFolders) {
                        throw new CrudServiceError("Workflow unlinking service is unavailable", {
                            statusCode: 500,
                            errorCode: "WORKFLOW_UNLINK_UNAVAILABLE",
                            traceId,
                            operation,
                        });
                    }
                    await unlinkAssetsFromFolders({
                        assetIds: plan.workflowIds,
                        workflowIds: plan.workflowIds,
                        folderIds: plan.uniqueTreeIds,
                        userId,
                        projectId: plan.projectId,
                        req,
                    });
                }
            }

            // 4. Permanently delete all unique folders per project deepest-first
            const deletedFolderIds = [];
            for (const plan of projectFolderPlans) {
                const deepestFirst = plan.uniqueTreeIds
                    .slice()
                    .sort((a, b) => getDepth(plan.byId, b) - getDepth(plan.byId, a));

                try {
                    for (const id of deepestFirst) {
                        const deleted = await this.db.folders.deleteOwned(id, userId);
                        if (deleted) {
                            deletedFolderIds.push(id);
                        }
                    }
                } catch (err) {
                    if (err?.code === "23503") {
                        throw new CrudServiceError("Cannot delete folder that still has dependent rows", {
                            statusCode: 409,
                            errorCode: "FOLDER_NOT_EMPTY",
                            traceId,
                            operation,
                        });
                    }
                    throw err;
                }
            }

            // 5. Permanently delete failed-only workflows directly (bypassing trash) & standalone characters/elements
            const effectiveConcurrency = clampBulkDeleteConcurrency(
                concurrency === undefined ? envConfig.bulkDeleteConcurrency : concurrency
            );

            const deletedFailedWorkflowIds = [];
            if (failedOnlyWorkflowIds.length > 0) {
                await runWithConcurrency(
                    failedOnlyWorkflowIds,
                    async (wfId) => {
                        await this._deleteAssetDirectly({
                            assetId: wfId,
                            userId,
                            req,
                        });
                        deletedFailedWorkflowIds.push(wfId);
                    },
                    { concurrency: effectiveConcurrency }
                );
            }

            const entityTasks = [
                ...standaloneCharIds.map((id) => ({ kind: "character", id })),
                ...standaloneElemIds.map((id) => ({ kind: "element", id })),
            ];

            if (entityTasks.length > 0) {
                await runWithConcurrency(
                    entityTasks,
                    async (task) => {
                        if (task.kind === "character") {
                            await this._deleteCharacterDirectly({
                                characterId: task.id,
                                userId,
                                req,
                            });
                        } else {
                            await this._deleteElementDirectly({
                                elementId: task.id,
                                userId,
                            });
                        }
                    },
                    { concurrency: effectiveConcurrency }
                );
            }

            const result = {
                ok: true,
                deleted_folder_ids: deletedFolderIds,
                trashed_asset_ids: trashedWorkflowIds,
                trashed_workflow_ids: trashedWorkflowIds,
                already_trashed_asset_ids: alreadyTrashedWorkflowIds,
                already_trashed_workflow_ids: alreadyTrashedWorkflowIds,
                deleted_asset_ids: deletedFailedWorkflowIds,
                deleted_workflow_ids: deletedFailedWorkflowIds,
                deleted_character_ids: standaloneCharIds,
                deleted_element_ids: standaloneElemIds,
                deleted_orphan_character_ids: standaloneCharIds,
                deleted_orphan_element_ids: standaloneElemIds,
            };

            crudOperationLog({
                traceId,
                operation,
                status: "ok",
                durationMs: Date.now() - start,
                deletedFolders: deletedFolderIds.length,
                trashedWorkflows: trashedWorkflowIds.length,
                alreadyTrashedWorkflows: alreadyTrashedWorkflowIds.length,
                deletedFailedWorkflows: deletedFailedWorkflowIds.length,
                deletedCharacters: standaloneCharIds.length,
                deletedElements: standaloneElemIds.length,
            });

            return result;
        } catch (err) {
            crudOperationLog({
                traceId,
                operation,
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Explicit-intent Trash Permanent Bulk Delete & Empty Trash.
     * Permanently destroys ONLY workflows currently in public.trash for userId,
     * executing cleanup through the configurable bounded-concurrency worker pool.
     */
    async deleteTrashed({
        userId,
        asset_ids,
        assetIds,
        workflow_ids,
        workflowIds,
        folder_ids,
        folderIds,
        all,
        project_id,
        projectId,
        concurrency,
        req = null,
    } = {}) {
        const traceId = randomUUID();
        const start = Date.now();
        const operation = "trash.deleteTrashed";

        try {
            if (!userId) {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation,
                });
            }

            // Reject non-empty (or invalid) folder_ids/folderIds: folders never live in Trash
            for (const rawFolders of [folder_ids, folderIds]) {
                if (rawFolders === undefined) continue;
                if (!Array.isArray(rawFolders) || rawFolders.length > 0) {
                    throw new CrudServiceError(
                        "Folders do not live in Trash and cannot be permanently deleted via /api/trash/delete",
                        {
                            statusCode: 400,
                            errorCode: "VALIDATION_ERROR",
                            traceId,
                            operation,
                        }
                    );
                }
            }

            if (all !== undefined && typeof all !== "boolean") {
                throw new CrudServiceError("'all' must be a boolean", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation,
                });
            }

            const isAllMode = all === true;
            const hasWorkflowIds =
                asset_ids !== undefined ||
                assetIds !== undefined ||
                workflow_ids !== undefined ||
                workflowIds !== undefined;

            if (isAllMode && hasWorkflowIds) {
                throw new CrudServiceError("Cannot specify both 'all: true' and 'asset_ids'/'workflow_ids'", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation,
                });
            }

            if (!isAllMode && !hasWorkflowIds) {
                throw new CrudServiceError("Either 'all: true' or 'asset_ids'/'workflow_ids' is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation,
                });
            }

            let targetWorkflowIds = [];

            if (isAllMode) {
                const rawProjectId = project_id !== undefined ? project_id : projectId;
                let normalizedProjectId = null;

                if (rawProjectId !== undefined && rawProjectId !== null && rawProjectId !== "") {
                    if (typeof rawProjectId !== "string" || !rawProjectId.trim()) {
                        throw new CrudServiceError("project_id must be a non-empty string", {
                            statusCode: 400,
                            errorCode: "VALIDATION_ERROR",
                            traceId,
                            operation,
                        });
                    }
                    normalizedProjectId = rawProjectId.trim();
                }

                if (normalizedProjectId) {
                    await assertOwns("project", normalizedProjectId, userId);
                    const assetsRepo = this.db.assets || this.db.workflows;
                    const workflowsResult = await assetsRepo.findByProject(normalizedProjectId, {
                        partitioned: true,
                    });
                    const trashedWfs = workflowsResult?.trashed || [];
                    const projectTrashedIds = [...new Set(trashedWfs.map((w) => w.id).filter(Boolean))];
                    if (projectTrashedIds.length > 0) {
                        const verifiedUserTrashedIds = await this._findUserTrashedWorkflowIds({
                            userId,
                            workflowIds: projectTrashedIds,
                        });
                        const verifiedSet = new Set(verifiedUserTrashedIds || []);
                        targetWorkflowIds = projectTrashedIds.filter((id) => verifiedSet.has(id));
                    }
                } else {
                    const userTrashedIds = await this._findUserTrashedWorkflowIds({ userId });
                    targetWorkflowIds = [...new Set((userTrashedIds || []).filter(Boolean))];
                }

                if (targetWorkflowIds.length === 0) {
                    crudOperationLog({
                        traceId,
                        operation,
                        status: "ok",
                        durationMs: Date.now() - start,
                        mode: "all",
                        count: 0,
                        projectId: normalizedProjectId || undefined,
                    });
                    return {
                        ok: true,
                        deleted_asset_ids: [],
                        deleted_workflow_ids: [],
                        count: 0,
                        deleted_media_count: 0,
                        storage_failures: [],
                    };
                }
            } else {
                const parsedAssets = parseStrictIdArray(asset_ids, assetIds, "asset_ids", {
                    stripWorkflowPrefix: true,
                    traceId,
                    operation,
                });
                const parsedLegacy = parseStrictIdArray(workflow_ids, workflowIds, "workflow_ids", {
                    stripWorkflowPrefix: true,
                    traceId,
                    operation,
                });
                const parsed = {
                    rawCount: parsedAssets.rawCount + parsedLegacy.rawCount,
                    uniqueIds: [...new Set([...parsedAssets.uniqueIds, ...parsedLegacy.uniqueIds])],
                };

                if (parsed.rawCount === 0) {
                    throw new CrudServiceError("workflow_ids must contain at least one workflow ID", {
                        statusCode: 400,
                        errorCode: "VALIDATION_ERROR",
                        traceId,
                        operation,
                    });
                }

                if (parsed.rawCount > BULK_DELETE_MAX_ITEMS) {
                    throw new CrudServiceError(
                        `Cannot permanently delete more than ${BULK_DELETE_MAX_ITEMS} workflows per request`,
                        {
                            statusCode: 400,
                            errorCode: "VALIDATION_ERROR",
                            traceId,
                            operation,
                        }
                    );
                }

                const ownedIds = await this._verifyAssetOwnershipBulk(
                    parsed.uniqueIds,
                    userId,
                    req
                );
                if (!ownedIds || ownedIds.length !== parsed.uniqueIds.length) {
                    throw new CrudServiceError("Workflow not found", {
                        statusCode: 404,
                        errorCode: "NOT_FOUND",
                        traceId,
                        operation,
                    });
                }

                const trashedIds = await this._findUserTrashedWorkflowIds({
                    userId,
                    workflowIds: ownedIds,
                });
                const trashedSet = new Set(trashedIds || []);
                const nonTrashedIds = ownedIds.filter((id) => !trashedSet.has(id));
                if (nonTrashedIds.length > 0) {
                    throw new CrudServiceError(
                        "One or more workflows are not in Trash and cannot be permanently deleted",
                        {
                            statusCode: 400,
                            errorCode: "WORKFLOW_NOT_IN_TRASH",
                            traceId,
                            operation,
                        }
                    );
                }

                targetWorkflowIds = ownedIds;
            }

            // Defense-in-depth: reject if any targeted workflow still has in-flight media
            const mediaStatusMap = await this._getMediaStatusesByWorkflowIds(targetWorkflowIds);
            const inFlightWorkflowIds = targetWorkflowIds.filter((wfId) =>
                hasInFlightMedia(mediaStatusMap.get(wfId))
            );
            if (inFlightWorkflowIds.length > 0) {
                throw new MediaConflictError("Cannot delete while media is still processing", {
                    context: { workflowIds: inFlightWorkflowIds, operation },
                });
            }

            const effectiveConcurrency = clampBulkDeleteConcurrency(
                concurrency === undefined ? envConfig.bulkDeleteConcurrency : concurrency
            );

            const perWorkflowResults = await runWithConcurrency(
                targetWorkflowIds,
                (workflowId) => this._deleteAssetDirectly({ assetId: workflowId, userId, req }),
                { concurrency: effectiveConcurrency }
            );

            const deletedWorkflowIds = [];
            let deletedMediaCount = 0;
            const storageFailures = [];

            for (let i = 0; i < targetWorkflowIds.length; i += 1) {
                const res = perWorkflowResults[i] || {};
                deletedWorkflowIds.push(res.workflowId || targetWorkflowIds[i]);
                deletedMediaCount += Number(res.deletedMediaCount || 0);
                if (Array.isArray(res.storageFailures) && res.storageFailures.length > 0) {
                    storageFailures.push(...res.storageFailures);
                }
            }

            crudOperationLog({
                traceId,
                operation,
                status: "ok",
                durationMs: Date.now() - start,
                mode: isAllMode ? "all" : "selected",
                count: deletedWorkflowIds.length,
                deletedMediaCount,
                storageFailureCount: storageFailures.length,
                concurrency: effectiveConcurrency,
            });

            return {
                ok: true,
                deleted_asset_ids: deletedWorkflowIds,
                deleted_workflow_ids: deletedWorkflowIds,
                count: deletedWorkflowIds.length,
                deleted_media_count: deletedMediaCount,
                storage_failures: storageFailures,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation,
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    async requestDelete({ kind = "workflow", id, userId, trash = true, req = null } = {}) {
        const traceId = randomUUID();
        const start = Date.now();
        const shouldMoveToTrash = !(trash === false || String(trash).toLowerCase() === "false");

        try {
            const { workflowId, entityKind, entityId } = await this._resolveOwnedWorkflowTarget({
                kind,
                id,
                userId,
                req,
                traceId,
            });

            if (entityKind === "element") {
                const res = await this._deleteElementDirectly({ elementId: entityId, userId });
                crudOperationLog({
                    traceId,
                    operation: "requestDelete:elementDirect",
                    status: "ok",
                    durationMs: Date.now() - start,
                    elementId: entityId,
                    kind,
                });
                return res;
            }
            if (entityKind === "character") {
                const res = await this._deleteCharacterDirectly({ characterId: entityId, userId, req });
                crudOperationLog({
                    traceId,
                    operation: "requestDelete:characterDirect",
                    status: "ok",
                    durationMs: Date.now() - start,
                    characterId: entityId,
                    kind,
                });
                return res;
            }

            const mediaStatusMap = await this._getMediaStatusesByWorkflowIds([workflowId]);
            const workflowMedia = mediaStatusMap.get(workflowId) || [];

            if (hasInFlightMedia(workflowMedia)) {
                throw new MediaConflictError("Cannot delete while media is still processing", {
                    context: { workflowId, kind },
                });
            }

            const isFailedOnlyWorkflow = areAllWorkflowMediaFailed(workflowMedia);

            if (shouldMoveToTrash === true && !isFailedOnlyWorkflow) {
                const inserted = await this._softDeleteOne({
                    assetId: workflowId,
                    userId,
                });

                if (inserted) {
                    crudOperationLog({
                        traceId,
                        operation: "requestDelete:trashed",
                        status: "ok",
                        durationMs: Date.now() - start,
                        workflowId,
                        kind,
                    });
                    return buildEmptyDeleteResult(workflowId, { trashed: true });
                }
            }

            const result = await this._deleteAssetDirectly({ assetId: workflowId, userId, req });
            crudOperationLog({
                traceId,
                operation: isFailedOnlyWorkflow ? "requestDelete:failedDirectPermanent" : "requestDelete:permanent",
                status: "ok",
                durationMs: Date.now() - start,
                workflowId,
                kind,
            });
            return result;
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "requestDelete",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    async requestDeleteMany({ ids = null, asset_ids = null, assetIds = null, workflow_ids = null, workflowIds = null, userId, trash = true, req = null } = {}) {
        const traceId = randomUUID();
        const start = Date.now();
        const rawIds = ids || asset_ids || assetIds || workflow_ids || workflowIds || [];
        const cleanIds = normalizeWorkflowIds(rawIds);

        try {
            if (!cleanIds.length) {
                throw new CrudServiceError("workflow_ids is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "requestDeleteMany",
                });
            }

            const ownedIds = await this._verifyAssetOwnershipBulk(cleanIds, userId, req);
            if (!ownedIds) {
                throw new CrudServiceError("Workflow not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "requestDeleteMany",
                });
            }

            const mediaStatusMap = await this._getMediaStatusesByWorkflowIds(ownedIds);
            const inFlightWorkflowIds = ownedIds.filter((wfId) =>
                hasInFlightMedia(mediaStatusMap.get(wfId))
            );
            if (inFlightWorkflowIds.length > 0) {
                throw new MediaConflictError("Cannot delete while media is still processing", {
                    context: { workflowIds: inFlightWorkflowIds, operation: "requestDeleteMany" },
                });
            }

            const settled = await Promise.allSettled(
                ownedIds.map((id) => this.requestDelete({ kind: "workflow", id, userId, trash, req }))
            );

            const successfulIds = settled
                .filter((r) => r.status === "fulfilled")
                .map((r) => r.value.workflowId);

            const anyTrashed = settled.some((r) => r.status === "fulfilled" && r.value?.trashed === true);

            const response = {
                asset_ids: successfulIds,
                workflow_ids: successfulIds,
                count: successfulIds.length,
                results: settled.map((r, i) => ({
                    id: ownedIds[i],
                    status: r.status,
                    ...(r.status === "fulfilled" ? r.value : { error: r.reason?.message }),
                })),
            };

            if (anyTrashed) {
                response.trashed = true;
            }

            crudOperationLog({
                traceId,
                operation: "requestDeleteMany",
                status: "ok",
                durationMs: Date.now() - start,
                count: successfulIds.length,
            });

            return response;
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "requestDeleteMany",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    async restore({ assetId, workflowId, userId } = {}) {
        const cleanId = cleanWorkflowId(assetId || workflowId);
        if (!cleanId) {
            throw new CrudServiceError("assetId/workflowId is required", {
                statusCode: 400,
                errorCode: "VALIDATION_ERROR",
                operation: "trash.restore",
            });
        }
        if (!userId) {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "trash.restore",
            });
        }

        const deleted = await this._restoreOne({
            assetId: cleanId,
            userId,
        });

        if (!deleted) {
            throw new CrudServiceError("Workflow not found in trash", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                operation: "trash.restore",
            });
        }

        return {
            asset_id: cleanId,
            workflow_id: cleanId,
            restored: true,
        };
    }

    async restoreAll({ userId, projectId = null, assetIds = null, workflowIds = null } = {}) {
        const start = Date.now();
        const traceId = randomUUID();

        if (!userId) {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                traceId,
                operation: "trash.restoreAll",
            });
        }

        const requestedIds = Array.isArray(assetIds)
            ? assetIds
            : (Array.isArray(workflowIds) ? workflowIds : null);
        let targetIds = null;

        if (projectId) {
            await assertOwns("project", projectId, userId);
            const assetsRepo = this.db.assets || this.db.workflows;
            const workflowsResult = await assetsRepo.findByProject(projectId, {
                partitioned: true,
            });
            const trashedWfs = workflowsResult?.trashed || [];
            targetIds = trashedWfs.map((w) => w.id).filter(Boolean);

            if (Array.isArray(requestedIds) && requestedIds.length > 0) {
                const passedIds = normalizeWorkflowIds(requestedIds);
                targetIds = targetIds.filter((id) => passedIds.includes(id));
            }

            if (targetIds.length === 0) {
                return {
                    restored: true,
                    count: 0,
                    asset_ids: [],
                    workflow_ids: [],
                };
            }
        } else if (Array.isArray(requestedIds)) {
            targetIds = normalizeWorkflowIds(requestedIds);
            if (targetIds.length === 0) {
                return {
                    restored: true,
                    count: 0,
                    asset_ids: [],
                    workflow_ids: [],
                };
            }
        }

        const restoredIds = await this._restoreMany({
            userId,
            assetIds: targetIds,
        });

        crudOperationLog({
            traceId,
            operation: "trash.restoreAll",
            status: "ok",
            durationMs: Date.now() - start,
            count: restoredIds.length,
            projectId: projectId || undefined,
        });

        return {
            restored: true,
            count: restoredIds.length,
            asset_ids: restoredIds,
            workflow_ids: restoredIds,
        };
    }

    // ── Canonical /v1/trash Operations ───────────────────────────────────────

    /**
     * Lists trashed assets for userId with keyset cursor pagination.
     * Resolves optional `projectId` (`"default"` -> default project; UUID -> owned check or 404; omitted -> user-wide)
     * and delegates to `assetService.listTrashedAssets(...)` (shared contract with System 4 Media).
     */
    async listTrashed({ userId, projectId = null, limit = 20, cursor = null } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        const operation = "trash.listTrashed";

        if (!userId) {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                traceId,
                operation,
            });
        }

        const { limit: parsedLimit, cursor: parsedCursor } = parsePaginationParams(
            { limit, cursor },
            { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
        );

        const resolvedProjectId = await this._resolveOptionalProjectId(projectId, userId, {
            traceId,
            operation,
        });

        if (typeof this.assetService?.listTrashedAssets !== "function") {
            throw new WorkspaceError(
                "WORKSPACE_CONFIGURATION_ERROR",
                "AssetService.listTrashedAssets is unavailable.",
                { statusCode: 500 }
            );
        }

        const result = await this.assetService.listTrashedAssets({
            userId,
            projectId: resolvedProjectId,
            limit: parsedLimit,
            cursor: parsedCursor,
        });

        const items = Array.isArray(result?.items)
            ? result.items
            : (Array.isArray(result?.data) ? result.data : []);
        const rawMeta = result?.meta && typeof result.meta === "object" ? result.meta : {};
        const hasMore = Boolean(rawMeta.has_more);

        crudOperationLog({
            traceId,
            operation,
            status: "ok",
            durationMs: Date.now() - start,
            count: items.length,
            projectId: resolvedProjectId || undefined,
        });

        return {
            data: items,
            meta: {
                limit: Number.isInteger(rawMeta.limit) ? rawMeta.limit : parsedLimit,
                has_more: hasMore,
                next_cursor: hasMore ? (rawMeta.next_cursor ?? null) : null,
            },
        };
    }

    /**
     * Restores a single trashed asset owned by userId.
     * Throws 404 if missing/foreign, 400 `asset_not_in_trash` if the asset is active (not in trash).
     * Returns the restored Asset DTO.
     */
    async restoreOne({ assetId, userId } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        const operation = "trash.restoreOne";

        if (!userId) {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                traceId,
                operation,
            });
        }

        const cleanId = cleanWorkflowId(assetId);
        if (!cleanId) {
            throw new CrudServiceError("asset_id is required", {
                statusCode: 400,
                errorCode: "INVALID_PARAMETER",
                param: "asset_id",
                traceId,
                operation,
            });
        }

        const isOwned = await this._verifyAssetOwnership(cleanId, userId);
        if (!isOwned) {
            throw new CrudServiceError("Asset not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                traceId,
                operation,
            });
        }

        const restoredRow = await this._restoreOne({
            assetId: cleanId,
            userId,
        });

        if (!restoredRow) {
            throw new CrudServiceError("Asset is not in trash.", {
                statusCode: 400,
                errorCode: "ASSET_NOT_IN_TRASH",
                code: "asset_not_in_trash",
                traceId,
                operation,
            });
        }

        let restoredDto = null;
        if (typeof this.assetService?.getAsset === "function") {
            restoredDto = await this.assetService.getAsset({ assetId: cleanId, userId });
        } else {
            const assetRepo = this._getAssetRepo();
            const fetched =
                typeof assetRepo?.findById === "function"
                    ? await assetRepo.findById(cleanId).catch(() => null)
                    : null;
            const row = fetched || restoredRow || {};
            restoredDto = {
                id: row.id || cleanId,
                project_id: row.project_id ?? null,
                folder_id: row.folder_id ?? null,
                name: row.display_name ?? row.name ?? "Untitled Asset",
                source_type: row.source_type ?? "generation",
                source_asset_id: row.source_asset_id ?? null,
                favorited: Boolean(row.favorited),
                metadata:
                    row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
                        ? row.metadata
                        : {},
                deleted_at: null,
                created_at: row.create_time ?? row.created_at ?? null,
            };
        }

        crudOperationLog({
            traceId,
            operation,
            status: "ok",
            durationMs: Date.now() - start,
            assetId: cleanId,
        });

        return restoredDto;
    }

    /**
     * Bulk restores trashed assets for userId.
     * Enforces strict XOR between `assetIds` (non-empty array <= 100) and `all: true` (with optional `projectId`).
     * Returns `{ restored_count, asset_ids }`.
     */
    async restoreBulk({ userId, assetIds, all, projectId = null } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        const operation = "trash.restoreBulk";

        if (!userId) {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                traceId,
                operation,
            });
        }

        if (all !== undefined && typeof all !== "boolean") {
            throw new CrudServiceError("'all' must be a boolean", {
                statusCode: 400,
                errorCode: "INVALID_PARAMETER",
                param: "all",
                traceId,
                operation,
            });
        }

        const isAllMode = all === true;
        const hasAssetIds = assetIds !== undefined;

        if (isAllMode && hasAssetIds) {
            throw new CrudServiceError("Cannot specify both 'all: true' and 'asset_ids'", {
                statusCode: 400,
                errorCode: "INVALID_PARAMETER",
                param: "asset_ids",
                traceId,
                operation,
            });
        }

        if (!isAllMode && !hasAssetIds) {
            throw new CrudServiceError("Either 'all: true' or 'asset_ids' is required", {
                statusCode: 400,
                errorCode: "INVALID_PARAMETER",
                param: "asset_ids",
                traceId,
                operation,
            });
        }

        let targetIds = null;

        if (isAllMode) {
            const resolvedProjectId = await this._resolveOptionalProjectId(projectId, userId, {
                traceId,
                operation,
            });

            if (resolvedProjectId) {
                const assetsRepo = this._getAssetRepo();
                const assetsResult = await assetsRepo.findByProject(resolvedProjectId, {
                    partitioned: true,
                });
                const trashedAssets = assetsResult?.trashed || [];
                targetIds = [...new Set(trashedAssets.map((a) => a.id).filter(Boolean))];
                if (targetIds.length === 0) {
                    return { restored_count: 0, asset_ids: [] };
                }
            }
        } else {
            const parsed = parseStrictIdArray(assetIds, undefined, "asset_ids", {
                stripWorkflowPrefix: true,
                traceId,
                operation,
            });
            if (parsed.rawCount === 0) {
                throw new CrudServiceError("asset_ids must contain at least one asset ID", {
                    statusCode: 400,
                    errorCode: "INVALID_PARAMETER",
                    param: "asset_ids",
                    traceId,
                    operation,
                });
            }
            if (parsed.rawCount > BULK_DELETE_MAX_ITEMS) {
                throw new CrudServiceError(
                    `Cannot restore more than ${BULK_DELETE_MAX_ITEMS} assets per request`,
                    {
                        statusCode: 400,
                        errorCode: "INVALID_PARAMETER",
                        param: "asset_ids",
                        details: { max: BULK_DELETE_MAX_ITEMS },
                        traceId,
                        operation,
                    }
                );
            }

            const ownedIds = await this._verifyAssetOwnershipBulk(parsed.uniqueIds, userId);
            if (!ownedIds || ownedIds.length !== parsed.uniqueIds.length) {
                throw new CrudServiceError("Asset not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation,
                });
            }
            targetIds = ownedIds;
        }

        const restoredIds = await this._restoreMany({
            userId,
            assetIds: targetIds,
        });

        crudOperationLog({
            traceId,
            operation,
            status: "ok",
            durationMs: Date.now() - start,
            mode: isAllMode ? "all" : "selected",
            count: restoredIds.length,
        });

        return {
            restored_count: restoredIds.length,
            asset_ids: restoredIds,
        };
    }

    /**
     * Permanently deletes a single trashed asset owned by userId.
     * Throws 404 if missing/foreign, 400 `asset_not_in_trash` if active, 409 `media_processing` if in-flight.
     * Returns `{ id, deleted: true, reaped_media_count }`.
     */
    async deleteOne({ assetId, userId } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        const operation = "trash.deleteOne";

        if (!userId) {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                traceId,
                operation,
            });
        }

        const cleanId = cleanWorkflowId(assetId);
        if (!cleanId) {
            throw new CrudServiceError("asset_id is required", {
                statusCode: 400,
                errorCode: "INVALID_PARAMETER",
                param: "asset_id",
                traceId,
                operation,
            });
        }

        const isOwned = await this._verifyAssetOwnership(cleanId, userId);
        if (!isOwned) {
            throw new CrudServiceError("Asset not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                traceId,
                operation,
            });
        }

        const trashedIds = await this._findUserTrashedWorkflowIds({
            userId,
            workflowIds: [cleanId],
        });
        if (!Array.isArray(trashedIds) || !trashedIds.includes(cleanId)) {
            throw new CrudServiceError(
                "Asset is not in trash and cannot be permanently deleted.",
                {
                    statusCode: 400,
                    errorCode: "ASSET_NOT_IN_TRASH",
                    code: "asset_not_in_trash",
                    traceId,
                    operation,
                }
            );
        }

        const mediaStatusMap = await this._getMediaStatusesByWorkflowIds([cleanId]);
        if (hasInFlightMedia(mediaStatusMap.get(cleanId))) {
            throw new MediaConflictError("Cannot delete while media is still processing", {
                context: { assetId: cleanId, operation },
            });
        }

        const deleteRes = await this._deleteAssetDirectly({ assetId: cleanId, userId });
        const reapedMediaCount = Number(
            deleteRes?.reaped_media_count ??
                deleteRes?.deletedOrphanCount ??
                deleteRes?.deletedMediaCount ??
                0
        );

        crudOperationLog({
            traceId,
            operation,
            status: "ok",
            durationMs: Date.now() - start,
            assetId: cleanId,
            reapedMediaCount,
        });

        return {
            id: cleanId,
            deleted: true,
            reaped_media_count: reapedMediaCount,
        };
    }

    /**
     * Permanently deletes multiple trashed assets or empties trash (`all: true`, optional `projectId`).
     * Enforces strict XOR between `assetIds` (1..100) and `all: true`.
     * Returns `{ deleted_count, asset_ids, reaped_media_count }`.
     */
    async deleteBulk({ userId, assetIds, all, projectId = null, concurrency } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        const operation = "trash.deleteBulk";

        if (!userId) {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                traceId,
                operation,
            });
        }

        if (all !== undefined && typeof all !== "boolean") {
            throw new CrudServiceError("'all' must be a boolean", {
                statusCode: 400,
                errorCode: "INVALID_PARAMETER",
                param: "all",
                traceId,
                operation,
            });
        }

        const isAllMode = all === true;
        const hasAssetIds = assetIds !== undefined;

        if (isAllMode && hasAssetIds) {
            throw new CrudServiceError("Cannot specify both 'all: true' and 'asset_ids'", {
                statusCode: 400,
                errorCode: "INVALID_PARAMETER",
                param: "asset_ids",
                traceId,
                operation,
            });
        }

        if (!isAllMode && !hasAssetIds) {
            throw new CrudServiceError("Either 'all: true' or 'asset_ids' is required", {
                statusCode: 400,
                errorCode: "INVALID_PARAMETER",
                param: "asset_ids",
                traceId,
                operation,
            });
        }

        let targetAssetIds = [];

        if (isAllMode) {
            const resolvedProjectId = await this._resolveOptionalProjectId(projectId, userId, {
                traceId,
                operation,
            });

            if (resolvedProjectId) {
                const assetsRepo = this._getAssetRepo();
                const assetsResult = await assetsRepo.findByProject(resolvedProjectId, {
                    partitioned: true,
                });
                const trashedAssets = assetsResult?.trashed || [];
                const projectTrashedIds = [...new Set(trashedAssets.map((a) => a.id).filter(Boolean))];
                if (projectTrashedIds.length > 0) {
                    const verifiedUserTrashedIds = await this._findUserTrashedWorkflowIds({
                        userId,
                        workflowIds: projectTrashedIds,
                    });
                    const verifiedSet = new Set(verifiedUserTrashedIds || []);
                    targetAssetIds = projectTrashedIds.filter((id) => verifiedSet.has(id));
                }
            } else {
                const userTrashedIds = await this._findUserTrashedWorkflowIds({ userId });
                targetAssetIds = [...new Set((userTrashedIds || []).filter(Boolean))];
            }

            if (targetAssetIds.length === 0) {
                return {
                    deleted_count: 0,
                    asset_ids: [],
                    reaped_media_count: 0,
                };
            }
        } else {
            const parsed = parseStrictIdArray(assetIds, undefined, "asset_ids", {
                stripWorkflowPrefix: true,
                traceId,
                operation,
            });

            if (parsed.rawCount === 0) {
                throw new CrudServiceError("asset_ids must contain at least one asset ID", {
                    statusCode: 400,
                    errorCode: "INVALID_PARAMETER",
                    param: "asset_ids",
                    traceId,
                    operation,
                });
            }

            if (parsed.rawCount > BULK_DELETE_MAX_ITEMS) {
                throw new CrudServiceError(
                    `Cannot permanently delete more than ${BULK_DELETE_MAX_ITEMS} assets per request`,
                    {
                        statusCode: 400,
                        errorCode: "INVALID_PARAMETER",
                        param: "asset_ids",
                        details: { max: BULK_DELETE_MAX_ITEMS },
                        traceId,
                        operation,
                    }
                );
            }

            const ownedIds = await this._verifyAssetOwnershipBulk(parsed.uniqueIds, userId);
            if (!ownedIds || ownedIds.length !== parsed.uniqueIds.length) {
                throw new CrudServiceError("Asset not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation,
                });
            }

            const trashedIds = await this._findUserTrashedWorkflowIds({
                userId,
                workflowIds: ownedIds,
            });
            const trashedSet = new Set(trashedIds || []);
            const nonTrashedIds = ownedIds.filter((id) => !trashedSet.has(id));
            if (nonTrashedIds.length > 0) {
                throw new CrudServiceError(
                    "One or more assets are not in trash and cannot be permanently deleted.",
                    {
                        statusCode: 400,
                        errorCode: "ASSET_NOT_IN_TRASH",
                        code: "asset_not_in_trash",
                        traceId,
                        operation,
                    }
                );
            }

            targetAssetIds = ownedIds;
        }

        const mediaStatusMap = await this._getMediaStatusesByWorkflowIds(targetAssetIds);
        const inFlightAssetIds = targetAssetIds.filter((id) =>
            hasInFlightMedia(mediaStatusMap.get(id))
        );
        if (inFlightAssetIds.length > 0) {
            throw new MediaConflictError("Cannot delete while media is still processing", {
                context: { assetIds: inFlightAssetIds, operation },
            });
        }

        const effectiveConcurrency = clampBulkDeleteConcurrency(
            concurrency === undefined ? envConfig.bulkDeleteConcurrency : concurrency
        );

        const perAssetResults = await runWithConcurrency(
            targetAssetIds,
            (id) => this._deleteAssetDirectly({ assetId: id, userId }),
            { concurrency: effectiveConcurrency }
        );

        const deletedIds = [];
        let reapedMediaCount = 0;

        for (let i = 0; i < targetAssetIds.length; i += 1) {
            const res = perAssetResults[i] || {};
            deletedIds.push(res.assetId || res.workflowId || targetAssetIds[i]);
            reapedMediaCount += Number(
                res.reaped_media_count ??
                    res.deletedOrphanCount ??
                    res.deletedMediaCount ??
                    0
            );
        }

        crudOperationLog({
            traceId,
            operation,
            status: "ok",
            durationMs: Date.now() - start,
            mode: isAllMode ? "all" : "selected",
            count: deletedIds.length,
            reapedMediaCount,
            concurrency: effectiveConcurrency,
        });

        return {
            deleted_count: deletedIds.length,
            asset_ids: deletedIds,
            reaped_media_count: reapedMediaCount,
        };
    }
}
