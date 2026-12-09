/**
 * WorkflowService
 * @owns System 4: Media & Storage — Assets
 * Platform Service — owns workflow entity lifecycle, metadata mutation,
 * moving workflows across folders/projects, cascading deletion,
 * and entity synchronization.
 *
 * Public methods:
 *   - updateWorkflowMetadata({ workflowId, updates, userId, req })
 *   - patchWorkflow({ id, userId, body, req })
 *   - moveToFolder({ assetId, folderId, userId })
 *   - deleteWorkflow({ workflowId, userId, req })
 *   - bulkDeleteWorkflows({ workflowIds, userId, req })
 *   - listOwnedWorkflowIdsInFolders({ folderIds, userId, projectId, req })
 *   - unlinkWorkflowsFromFolders({ workflowIds, folderIds, userId, projectId, req })
 *   - toggleLike({ workflowId, userId, req })
 *   - bulkToggleLike({ workflowIds, favorited, userId, req })
 *   - setPrimaryMedia({ workflowId, mediaId, userId, req })
 *   - detachMedia({ mediaId, projectId, sessionId, displayName, userId, req })
 *   - deleteMedia({ mediaId, userId, req })
 */

import { randomUUID } from "node:crypto";
import { crudOperationLog, CrudServiceError, AppError, createLogger, safePublicRouteError } from "#shared";
import { toAssetDto } from "./assetDto.js";
import { WorkflowAuthorizationService } from "./WorkflowAuthorizationService.js";
import { WorkflowMediaService } from "./WorkflowMediaService.js";
import { hasInFlightMedia } from "../../media/tools.js";
import { MediaConflictError } from "../../errors.js";
import { assertOwns } from "#identity/tools";

const workflowServiceLogger = createLogger("workflow");

function normalizeWorkflowIds(input) {
    const values = Array.isArray(input) ? input : [input];
    return [...new Set(values.map((v) => String(v || "").trim()).filter(Boolean))];
}

export class WorkflowService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db            - Repository map (db.workflows, db.media, db.projects, db.folders)
     * @param {Object} deps.storageService - StorageService instance
     * @param {Object} [deps.authService] - Optional pre-configured WorkflowAuthorizationService
     * @param {Object} [deps.mediaService] - Optional pre-configured WorkflowMediaService
     * @param {Object} [deps.folderService] - Optional FolderService instance
     */
    constructor({ db, storageService, authService, mediaService, folderService = null, mediaUploadService = null }) {
        this.db = db;
        this.storageService = storageService;
        this.folderService = folderService;

        this.authService = authService || new WorkflowAuthorizationService({ db });
        this.mediaService = mediaService || new WorkflowMediaService({
            db,
            storageService,
            authService: this.authService,
            mediaUploadService,
        });
    }

    // ── Backwards-compatible Auth Delegates ───────────────────────────────────

    async _verifyWorkflowOwnership(workflowId, userId, req = null) {
        return this.authService.verifyWorkflowOwnership(workflowId, userId, req);
    }

    async _verifyWorkflowOwnershipBulk(workflowIds, userId, req = null) {
        return this.authService.verifyWorkflowOwnershipBulk(workflowIds, userId, req);
    }

    async _verifyMediaOwnership(mediaId, userId, req = null) {
        return this.authService.verifyMediaOwnership(mediaId, userId, req);
    }

    // ── updateWorkflowMetadata ───────────────────────────────────────────────

    async updateWorkflowMetadata({ assetId, workflowId, updates, userId, req = null }) {
        const traceId = randomUUID();
        const start = Date.now();
        const cleanWorkflowId = String(assetId || workflowId || "").replace(/^(?:workflows|assets)\//, "").trim();

        crudOperationLog({ traceId, operation: "updateWorkflowMetadata", workflowId: cleanWorkflowId });

        try {
            const isAuthorized = await this.authService.verifyWorkflowOwnership(cleanWorkflowId, userId, req);
            if (!isAuthorized) {
                crudOperationLog({
                    traceId,
                    operation: "updateWorkflowMetadata",
                    status: "error",
                    userId,
                    resourceId: cleanWorkflowId,
                    resourceType: "workflow",
                    errorCode: "NOT_FOUND",
                    message: "Workflow not found",
                });
                throw new CrudServiceError("Workflow not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "updateWorkflowMetadata",
                });
            }

            const allowedFields = {};
            if (updates.display_name !== undefined) {
                const cleaned = String(updates.display_name || "").replace(/^@+/, "").trim();
                if (cleaned.length > 0) allowedFields.display_name = cleaned;
            }
            if (updates.favorited !== undefined) {
                allowedFields.favorited = Boolean(updates.favorited);
            }

            let primaryUpdated = false;
            const primaryId = updates.primaryMediaId !== undefined ? updates.primaryMediaId : updates.primary_media_id;
            if (primaryId !== undefined) {
                primaryUpdated = true;
                if (primaryId) {
                    if (this.mediaService?.setPrimaryMedia) {
                        await this.mediaService.setPrimaryMedia({ workflowId: cleanWorkflowId, mediaId: primaryId, userId, req });
                    } else if (this.db.workflowMedia?.setPrimaryMedia) {
                        await this.db.workflowMedia.setPrimaryMedia({ workflowId: cleanWorkflowId, mediaId: primaryId });
                    }
                } else {
                    if (this.mediaService?.clearPrimaryMedia) {
                        await this.mediaService.clearPrimaryMedia({ workflowId: cleanWorkflowId, userId, req });
                    } else if (this.db.workflowMedia?.clearPrimaryMedia) {
                        await this.db.workflowMedia.clearPrimaryMedia({ workflowId: cleanWorkflowId });
                    }
                }
            }

            if (Object.keys(allowedFields).length === 0 && !primaryUpdated) {
                throw new CrudServiceError("No supported workflow fields provided", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "updateWorkflowMetadata",
                });
            }

            const workflow = Object.keys(allowedFields).length > 0
                ? await this.db.workflows.updateFields(cleanWorkflowId, allowedFields)
                : { id: cleanWorkflowId };

            if (primaryUpdated) {
                workflow.primary_media_id = primaryId || null;
                workflow.primaryMediaId = primaryId || null;
            }

            crudOperationLog({
                traceId,
                operation: "updateWorkflowMetadata",
                status: "ok",
                durationMs: Date.now() - start,
                workflowId: cleanWorkflowId,
            });

            return { workflow };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "updateWorkflowMetadata",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    // ── toggleLike & bulkToggleLike ──────────────────────────────────────────

    async toggleLike({ assetId, workflowId, userId, req = null }) {
        const targetId = assetId || workflowId;
        const isAuthorized = await this.authService.verifyWorkflowOwnership(targetId, userId, req);
        if (!isAuthorized) {
            crudOperationLog({
                operation: "toggleLike",
                status: "error",
                userId,
                resourceId: targetId,
                resourceType: "asset",
                errorCode: "NOT_FOUND",
                message: "Asset not found",
            });
            throw new CrudServiceError("Asset not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                operation: "toggleLike",
            });
        }

        const wf = await this.db.workflows.findById(targetId, "favorited");
        const nextFavorited = !wf?.favorited;
        const updated = await this.db.workflows.updateFields(targetId, { favorited: nextFavorited });

        return { favorited: updated?.favorited };
    }

    async bulkToggleLike({ assetIds, workflowIds = [], favorited, userId, req = null }) {
        const cleanIds = normalizeWorkflowIds(assetIds !== undefined ? assetIds : workflowIds);
        if (!cleanIds.length) {
            throw new CrudServiceError("asset_ids or workflow_ids is required", {
                statusCode: 400,
                errorCode: "VALIDATION_ERROR",
                operation: "bulkToggleLike",
            });
        }

        const ownedIds = await this.authService.verifyWorkflowOwnershipBulk(cleanIds, userId, req);
        if (!ownedIds) {
            crudOperationLog({
                operation: "bulkToggleLike",
                status: "error",
                userId,
                resourceIds: cleanIds,
                resourceType: "asset",
                errorCode: "NOT_FOUND",
                message: "Asset not found",
            });
            throw new CrudServiceError("Asset not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                operation: "bulkToggleLike",
            });
        }

        const assetRepo = this.db.assets || this.db.workflows;
        let currentRows;
        if (typeof assetRepo?.findFavoritedByIds === "function") {
            currentRows = await assetRepo.findFavoritedByIds(ownedIds);
        } else {
            const { data: rows, error: getErr } = await assetRepo.client()
                .from("assets")
                .select("id, favorited")
                .in("id", ownedIds);
            if (getErr) throw getErr;
            currentRows = rows;
        }

        const allCurrentlyFavorited = (currentRows || []).every((row) => Boolean(row.favorited));
        const nextFavorited = favorited === undefined ? !allCurrentlyFavorited : Boolean(favorited);

        let data;
        if (typeof assetRepo?.bulkUpdateFavorited === "function") {
            data = await assetRepo.bulkUpdateFavorited(ownedIds, nextFavorited);
        } else {
            const { data: updatedRows, error } = await assetRepo.client()
                .from("assets")
                .update({ favorited: nextFavorited })
                .in("id", ownedIds)
                .select("id, favorited");
            if (error) throw error;
            data = updatedRows;
        }

        return {
            asset_ids: ownedIds,
            workflow_ids: ownedIds,
            count: ownedIds.length,
            favorited: nextFavorited,
            assets: data || [],
            workflows: data || [],
        };
    }

    async _assertWorkflowsMediaNotInFlight(workflowIds = []) {
        const cleanIds = normalizeWorkflowIds(workflowIds);
        if (!cleanIds.length) return;

        const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia;
        if (typeof assetMediaRepo?.findMediaStatusesByWorkflowIds === "function") {
            const statusMap = await assetMediaRepo.findMediaStatusesByWorkflowIds(cleanIds);
            if (statusMap instanceof Map) {
                for (const wfId of cleanIds) {
                    if (hasInFlightMedia(statusMap.get(wfId))) {
                        throw new MediaConflictError("Cannot delete workflow while media is still processing", {
                            context: { workflowId: wfId },
                        });
                    }
                }
            }
            return;
        }

        if (typeof assetMediaRepo?.findByWorkflow === "function") {
            for (const wfId of cleanIds) {
                const rows = await assetMediaRepo.findByWorkflow(wfId);
                if (hasInFlightMedia(rows)) {
                    throw new MediaConflictError("Cannot delete workflow while media is still processing", {
                        context: { workflowId: wfId },
                    });
                }
            }
            return;
        }

        if (typeof this.db?.media?.findMediaStatusesByWorkflowIds === "function") {
            const statusMap = await this.db.media.findMediaStatusesByWorkflowIds(cleanIds);
            if (statusMap instanceof Map) {
                for (const wfId of cleanIds) {
                    if (hasInFlightMedia(statusMap.get(wfId))) {
                        throw new MediaConflictError("Cannot delete workflow while media is still processing", {
                            context: { workflowId: wfId },
                        });
                    }
                }
            }
            return;
        }

        if (typeof this.db?.media?.findByWorkflow === "function") {
            for (const wfId of cleanIds) {
                const rows = await this.db.media.findByWorkflow(wfId);
                if (hasInFlightMedia(rows)) {
                    throw new MediaConflictError("Cannot delete workflow while media is still processing", {
                        context: { workflowId: wfId },
                    });
                }
            }
        }
    }

    // ── deleteWorkflow ───────────────────────────────────────────────────────

    async deleteWorkflow({ assetId, workflowId, userId, req = null }) {
        const traceId = randomUUID();
        const start = Date.now();
        const targetId = assetId || workflowId;

        crudOperationLog({ traceId, operation: "deleteWorkflow", assetId: targetId, workflowId: targetId });

        try {
            if (!targetId) {
                throw new CrudServiceError("assetId or workflowId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "deleteWorkflow",
                });
            }

            const isAuthorized = await this.authService.verifyWorkflowOwnership(targetId, userId, req);
            if (!isAuthorized) {
                crudOperationLog({
                    traceId,
                    operation: "deleteWorkflow",
                    status: "error",
                    userId,
                    resourceId: targetId,
                    resourceType: "asset",
                    errorCode: "NOT_FOUND",
                    message: "Asset not found",
                });
                throw new CrudServiceError("Asset not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "deleteWorkflow",
                });
            }

            if (typeof this.mediaService?.assertWorkflowMediaNotInFlight === "function") {
                await this.mediaService.assertWorkflowMediaNotInFlight(targetId);
            } else {
                await this._assertWorkflowsMediaNotInFlight([targetId]);
            }

            const release = await this.mediaService.releaseWorkflowMedia({ assetId: targetId, workflowId: targetId });

            await this.db.workflows.deleteById(targetId);

            crudOperationLog({
                traceId,
                operation: "deleteWorkflow",
                status: "ok",
                durationMs: Date.now() - start,
                assetId: targetId,
                workflowId: targetId,
            });

            return {
                assetId: targetId,
                workflowId: targetId,
                unlinkedMediaCount: release.unlinkedMediaIds?.length || 0,
                deletedOrphanCount: release.deletedOrphanIds?.length || 0,
                deletedMediaCount: release.deletedOrphanIds?.length || 0,
                storageFailures: [],
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "deleteWorkflow",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    // ── bulkDeleteWorkflows ──────────────────────────────────────────────────

    async bulkDeleteWorkflows({ assetIds, workflowIds = [], userId, req = null }) {
        const traceId = randomUUID();
        const start = Date.now();

        const cleanIds = normalizeWorkflowIds(assetIds !== undefined ? assetIds : workflowIds);
        crudOperationLog({ traceId, operation: "bulkDeleteWorkflows", count: cleanIds.length });

        try {
            if (!cleanIds.length) {
                throw new CrudServiceError("asset_ids or workflow_ids is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "bulkDeleteWorkflows",
                });
            }

            const ownedIds = await this.authService.verifyWorkflowOwnershipBulk(cleanIds, userId, req);
            if (!ownedIds) {
                crudOperationLog({
                    traceId,
                    operation: "bulkDeleteWorkflows",
                    status: "error",
                    userId,
                    resourceIds: cleanIds,
                    resourceType: "asset",
                    errorCode: "NOT_FOUND",
                    message: "Asset not found",
                });
                throw new CrudServiceError("Asset not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "bulkDeleteWorkflows",
                });
            }

            await this._assertWorkflowsMediaNotInFlight(ownedIds);

            const results = await Promise.allSettled(
                ownedIds.map((id) => this.deleteWorkflow({ assetId: id, workflowId: id, userId, req }))
            );

            const successful = results
                .filter((r) => r.status === "fulfilled")
                .map((r) => r.value.assetId || r.value.workflowId);

            crudOperationLog({
                traceId,
                operation: "bulkDeleteWorkflows",
                status: "ok",
                durationMs: Date.now() - start,
                count: successful.length,
            });

            return {
                asset_ids: successful,
                workflow_ids: successful,
                count: successful.length,
                results: results.map((r, i) => ({
                    id: ownedIds[i],
                    status: r.status,
                    ...(r.status === "fulfilled" ? r.value : { error: safePublicRouteError(r.reason).publicMessage }),
                })),
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "bulkDeleteWorkflows",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Lists every workflow ID (active and already-trashed) whose folder_id is in folderIds
     * and verifies bulk ownership before any folder-deletion mutation runs.
     */
    async listOwnedWorkflowIdsInFolders({ folderIds = [], userId, projectId, req = null } = {}) {
        const uniqueFolderIds = [...new Set((folderIds || []).filter(Boolean))];
        if (!uniqueFolderIds.length || !userId || !projectId) {
            return [];
        }

        const ids = await this.db.workflows.listIdsByFolderIds({
            folderIds: uniqueFolderIds,
            projectId,
            userId,
        });
        if (!ids.length) {
            return [];
        }

        const ownedIds = await this.authService.verifyWorkflowOwnershipBulk(ids, userId, req);
        if (!ownedIds) {
            throw new CrudServiceError("Workflow not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                operation: "listOwnedWorkflowIdsInFolders",
            });
        }

        return ownedIds;
    }

    /**
     * Clears folder_id = NULL on owned workflows belonging to the given folders.
     * FolderService calls this after idempotently moving workflows to Trash and
     * before permanently deleting the folders deepest-first.
     */
    async unlinkWorkflowsFromFolders({ assetIds, workflowIds = [], folderIds = [], userId, projectId, req = null } = {}) {
        const cleanWorkflowIds = normalizeWorkflowIds(assetIds !== undefined ? assetIds : workflowIds);
        const uniqueFolderIds = [...new Set((folderIds || []).filter(Boolean))];
        if (!cleanWorkflowIds.length || !uniqueFolderIds.length || !userId || !projectId) {
            return { asset_ids: [], workflow_ids: [], count: 0 };
        }

        const ownedIds = await this.authService.verifyWorkflowOwnershipBulk(cleanWorkflowIds, userId, req);
        if (!ownedIds) {
            throw new CrudServiceError("Asset not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                operation: "unlinkWorkflowsFromFolders",
            });
        }

        const unlinkedIds = await this.db.workflows.clearFolderIds({
            assetIds: ownedIds,
            workflowIds: ownedIds,
            folderIds: uniqueFolderIds,
            projectId,
        });

        return { asset_ids: unlinkedIds, workflow_ids: unlinkedIds, count: unlinkedIds.length };
    }

    // ── Media Delegations to WorkflowMediaService ─────────────────────────────

    async clearPrimaryMedia(params) {
        if (this.mediaService?.clearPrimaryMedia) {
            return this.mediaService.clearPrimaryMedia(params);
        }
        if (this.db.workflowMedia?.clearPrimaryMedia) {
            return this.db.workflowMedia.clearPrimaryMedia(params);
        }
    }

    async setPrimaryMedia(params) {
        return this.mediaService.setPrimaryMedia(params);
    }

    async detachMedia(params) {
        return this.mediaService.detachMedia(params);
    }

    async deleteMedia(params) {
        return this.mediaService.deleteMedia(params);
    }

    // ── Folder & Patch Operations ─────────────────────────────────────────────

    /**
     * Moves a workflow asset into a target folder within the same project, or to project root if folderId is null/"none".
     * Validates folderId format (UUID), enforces workflow ownership, asserts folder usability in the project,
     * updates workflow folder_id in repository, and returns public Asset DTO.
     *
     * @param {Object} params
     * @param {string} params.assetId
     * @param {string|null} params.folderId
     * @param {string} params.userId
     * @returns {Promise<Object>} Formatted Asset DTO
     */
    async moveToFolder({ assetId, workflowId, folderId, userId }) {
        const rawTargetId = assetId || workflowId;
        if (!rawTargetId) {
            const err = new AppError("Asset ID is required", 400);
            err.errorCode = "VALIDATION_ERROR";
            throw err;
        }
        if (!userId) {
            const err = new AppError("Authentication required", 401);
            err.errorCode = "UNAUTHORIZED";
            throw err;
        }

        let targetFolderId = null;
        if (folderId !== null && folderId !== undefined && String(folderId).toLowerCase() !== "none") {
            const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            if (typeof folderId !== "string" || !folderId.trim() || !UUID_REGEX.test(folderId.trim())) {
                const err = new AppError("folderId must be a valid UUID or null", 400);
                err.errorCode = "VALIDATION_ERROR";
                throw err;
            }
            targetFolderId = folderId.trim();
        }

        let targetWorkflowId = String(rawTargetId || "").replace(/^(?:workflows|assets)\//, "").trim();

        // Resolve media_id to its parent asset_id if targetWorkflowId is a media record
        const wfExists = await this.db.workflows?.findById(targetWorkflowId).catch(() => null);
        if (!wfExists && this.db.workflowMedia?.findByMedia) {
            const links = await this.db.workflowMedia.findByMedia(targetWorkflowId).catch(() => []);
            const linkedAssetId = links?.[0]?.asset_id || links?.[0]?.assetId || links?.[0]?.workflow_id || links?.[0]?.workflowId;
            if (linkedAssetId) {
                targetWorkflowId = linkedAssetId;
            }
        }

        // 1. Assert asset ownership (returns 404 on missing or foreign asset)
        const asset = await assertOwns("asset", targetWorkflowId, userId);

        // 2. If targetFolderId is provided, validate folder is usable in this project
        if (targetFolderId !== null) {
            if (this.folderService) {
                await this.folderService.assertFolderUsable(targetFolderId, userId, asset.project_id);
            } else {
                const folder = await this.db.folders.findOwnedInProject(targetFolderId, asset.project_id, userId);
                if (!folder) {
                    const err = new AppError("Target folder not found in project", 404);
                    err.errorCode = "NOT_FOUND";
                    throw err;
                }
            }
        }

        // 3. Update folder_id in DB scoped by user and project
        try {
            const updated = await this.db.workflows.updateFolderId(targetWorkflowId, targetFolderId, userId, asset.project_id);
            return toAssetDto(updated || { ...asset, folder_id: targetFolderId });
        } catch (dbErr) {
            if (dbErr.code === "23503" || dbErr.code === "PGRST116" || dbErr.statusCode === 404) {
                const err = new AppError("Asset or target folder not found in project", 404);
                err.errorCode = "NOT_FOUND";
                throw err;
            }
            throw dbErr;
        }
    }

    /**
     * Handles generic workflow update with mass-assignment defense, workflow/media resolution,
     * metadata update, and optional character/element synchronization.
     *
     * @param {Object} params
     * @param {string} params.id
     * @param {string} params.userId
     * @param {Object} params.body
     * @param {Object} [params.req]
     * @returns {Promise<{ workflow: Object, displayName: string }>}
     */
    async patchWorkflow({ id, userId, body = {}, req = null }) {
        const forbiddenKeys = ["folderId", "folder_id", "projectId", "project_id", "userId", "user_id"];
        for (const key of forbiddenKeys) {
            if (body[key] !== undefined) {
                const err = new AppError(`Updating '${key}' via generic workflow update is forbidden`, 400);
                err.code = "MASS_ASSIGNMENT_FORBIDDEN";
                err.errorCode = "MASS_ASSIGNMENT_FORBIDDEN";
                throw err;
            }
        }

        const cleanId = String(id || "").replace(/^(?:workflows|assets)\//, "").trim();
        let targetWorkflowId = cleanId;

        // Resolve media_id to its parent asset_id if cleanId is not directly an asset
        const wfExists = await this.db.workflows.findById(cleanId).catch(() => null);
        if (!wfExists && this.db.workflowMedia?.findByMedia) {
            const links = await this.db.workflowMedia.findByMedia(cleanId).catch(() => []);
            const linkedAssetId = links?.[0]?.asset_id || links?.[0]?.assetId || links?.[0]?.workflow_id || links?.[0]?.workflowId;
            if (linkedAssetId) {
                targetWorkflowId = linkedAssetId;
            }
        }

        const { display_name, name, primary_media_id, favorited } = body;
        const updates = {};
        const targetName = display_name !== undefined ? display_name : name;
        if (targetName !== undefined) updates.display_name = targetName;
        if (primary_media_id !== undefined) updates.primary_media_id = primary_media_id;
        if (favorited !== undefined) updates.favorited = favorited;

        const result = await this.updateWorkflowMetadata({
            workflowId: targetWorkflowId,
            updates,
            userId,
            req,
        });

        return { workflow: result.workflow, displayName: targetName };
    }
}

export default WorkflowService;
