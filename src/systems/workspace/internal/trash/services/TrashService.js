/**
 * TrashService
 * @owns System 4: Workspace (Trash Module) — Asset trash lifecycle (soft-delete to Trash, restore, and permanent delete)
 *
 * Scoped strictly to `Asset` (`assets.deleted_at`) per ADR-0018 & ADR-0019.
 * Characters, Elements, Folders, and raw Media delete permanently and never enter Trash.
 * Routes all asset persistence through Layer 3 `internal/assets/tools.js` (zero raw `db.trash`).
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
import { assertWorkspaceOwns as assertOwns } from "../../ownership.js";
import {
    hasInFlightMedia,
    areAllWorkflowMediaFailed,
    getMediaStatusesByWorkflowIds,
} from "../../media/tools.js";
import { projectRepository } from "../../projects/tools.js";
import {
    deleteAsset,
    softDeleteAsset,
    restoreAsset,
    restoreAssets,
    findTrashedAssetIds,
    listTrashedAssetIdsByProject,
} from "../../assets/tools.js";
import { MediaConflictError, WorkspaceError } from "../../errors.js";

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
                throw new CrudServiceError(`Each entry in ${label} must be a non-empty string`, {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation,
                });
            }
            const trimmed = stripWorkflowPrefix ? cleanWorkflowId(item) : item.trim();
            if (!trimmed) {
                throw new CrudServiceError(`Each entry in ${label} must be a non-empty string`, {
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
        authService = null,
    } = {}) {
        const resolvedAssetService = assetService || workflowService;
        if (!db?.assets && !db?.workflows) {
            throw new WorkspaceError("WORKSPACE_CONFIGURATION_ERROR", "TrashService requires db.assets (AssetRepository) for soft-delete lifecycle", { statusCode: 500 });
        }
        if (!resolvedAssetService) {
            throw new WorkspaceError("WORKSPACE_CONFIGURATION_ERROR", "TrashService requires assetService", { statusCode: 500 });
        }

        this.db = db;
        this.assetService = resolvedAssetService;
        this.authService = authService || resolvedAssetService.authService;
    }

    _assetRepo() {
        return this.db?.assets || this.db?.workflows || null;
    }

    _requireUserId(userId, { traceId, operation }) {
        if (!userId) {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                traceId,
                operation,
            });
        }
    }

    _parseBulkMode({ all, hasExplicitIds, errorCode, idsLabel, traceId, operation }) {
        if (all !== undefined && typeof all !== "boolean") {
            throw new CrudServiceError("'all' must be a boolean", {
                statusCode: 400,
                errorCode,
                ...(errorCode === "INVALID_PARAMETER" ? { param: "all" } : {}),
                traceId,
                operation,
            });
        }

        const isAllMode = all === true;
        if (isAllMode && hasExplicitIds) {
            throw new CrudServiceError(`Cannot specify both 'all: true' and ${idsLabel}`, {
                statusCode: 400,
                errorCode,
                ...(errorCode === "INVALID_PARAMETER" ? { param: "asset_ids" } : {}),
                traceId,
                operation,
            });
        }
        if (!isAllMode && !hasExplicitIds) {
            throw new CrudServiceError(`Either 'all: true' or ${idsLabel} is required`, {
                statusCode: 400,
                errorCode,
                ...(errorCode === "INVALID_PARAMETER" ? { param: "asset_ids" } : {}),
                traceId,
                operation,
            });
        }
        return isAllMode;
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
        const verified = [];
        for (const id of assetIds || []) {
            const ok = await this._verifyAssetOwnership(id, userId, req);
            if (!ok) return null;
            verified.push(id);
        }
        return verified;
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
        const projectsRepo = this.db?.projects || projectRepository;

        if (clean === "default") {
            const defaultProject =
                typeof projectsRepo?.ensureDefaultProject === "function"
                    ? await projectsRepo.ensureDefaultProject(userId)
                    : null;
            if (!defaultProject?.id) {
                throw new WorkspaceError(
                    "WORKSPACE_CONFIGURATION_ERROR",
                    "Default project could not be resolved.",
                    { statusCode: 500 }
                );
            }
            return defaultProject.id;
        }

        if (typeof projectsRepo?.findOwnedProject === "function") {
            const owned = await projectsRepo.findOwnedProject(clean, userId);
            if (!owned) {
                throw new CrudServiceError("Project not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation,
                });
            }
            return clean;
        }

        if (typeof projectsRepo?.findByUser === "function") {
            const matches = await projectsRepo.findByUser(userId, clean);
            if (!matches || matches.length === 0) {
                throw new CrudServiceError("Project not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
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

    async _resolveOwnedAssetTarget({ kind, id, userId, req, traceId }) {
        if (kind === "asset" || kind === "workflow") {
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
                throw new CrudServiceError("Asset not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "requestDelete",
                });
            }
            return { assetId: cleanId };
        }

        throw new CrudServiceError(`Trash only supports assets; unsupported delete kind: ${kind}`, {
            statusCode: 400,
            errorCode: "VALIDATION_ERROR",
            traceId,
            operation: "requestDelete",
        });
    }

    async permanentlyDeleteByWorkflowOwner({ assetId, workflowId, userId, req = null }) {
        return this._deleteAssetDirectly({ assetId: assetId || workflowId, userId, req });
    }

    async _getMediaStatusesByWorkflowIds(workflowIds = []) {
        return getMediaStatusesByWorkflowIds({
            assetIds: workflowIds,
            workflowIds,
            mediaRepo: this.db?.media || null,
            assetMediaRepo: this.db?.assetMedia || this.db?.workflowMedia || null,
        });
    }

    async _assertNoInFlightMedia(assetIds, { contextKey = "assetIds", operation } = {}) {
        const mediaStatusMap = await this._getMediaStatusesByWorkflowIds(assetIds);
        const inFlight = assetIds.filter((id) => hasInFlightMedia(mediaStatusMap.get(id)));
        if (inFlight.length > 0) {
            throw new MediaConflictError("Cannot delete while media is still processing", {
                context: { [contextKey]: inFlight, operation },
            });
        }
    }

    async _resolveAllTrashedIds({ userId, projectId }) {
        const assetRepo = this._assetRepo();
        if (projectId) {
            const projectTrashedIds = await listTrashedAssetIdsByProject({ projectId, assetRepo });
            if (projectTrashedIds.length === 0) return [];
            const verified = await findTrashedAssetIds({ userId, assetIds: projectTrashedIds, assetRepo });
            const verifiedSet = new Set(verified || []);
            return projectTrashedIds.filter((id) => verifiedSet.has(id));
        }
        const userTrashedIds = await findTrashedAssetIds({ userId, assetRepo });
        return [...new Set((userTrashedIds || []).filter(Boolean))];
    }

    async _runPermanentDeleteBatch({ targetIds, userId, concurrency, req = null }) {
        const effectiveConcurrency = clampBulkDeleteConcurrency(
            concurrency === undefined ? envConfig.bulkDeleteConcurrency : concurrency
        );
        const perResults = await runWithConcurrency(
            targetIds,
            (id) => this._deleteAssetDirectly({ assetId: id, userId, req }),
            { concurrency: effectiveConcurrency }
        );

        const deletedIds = [];
        let deletedMediaCount = 0;
        let reapedMediaCount = 0;
        const storageFailures = [];

        for (let i = 0; i < targetIds.length; i += 1) {
            const res = perResults[i] || {};
            deletedIds.push(res.assetId || res.workflowId || targetIds[i]);
            deletedMediaCount += Number(res.deletedMediaCount || 0);
            reapedMediaCount += Number(
                res.reaped_media_count ?? res.deletedOrphanCount ?? res.deletedMediaCount ?? 0
            );
            if (Array.isArray(res.storageFailures) && res.storageFailures.length > 0) {
                storageFailures.push(...res.storageFailures);
            }
        }

        return { deletedIds, deletedMediaCount, reapedMediaCount, storageFailures, effectiveConcurrency };
    }

    // ── Legacy / Internal Trash Operations ───────────────────────────────────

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
            this._requireUserId(userId, { traceId, operation });

            for (const rawFolders of [folder_ids, folderIds]) {
                if (rawFolders === undefined) continue;
                if (!Array.isArray(rawFolders) || rawFolders.length > 0) {
                    throw new CrudServiceError(
                        "Folders do not live in Trash and cannot be permanently deleted via /api/trash/delete",
                        { statusCode: 400, errorCode: "VALIDATION_ERROR", traceId, operation }
                    );
                }
            }

            const hasWorkflowIds =
                asset_ids !== undefined ||
                assetIds !== undefined ||
                workflow_ids !== undefined ||
                workflowIds !== undefined;

            const isAllMode = this._parseBulkMode({
                all,
                hasExplicitIds: hasWorkflowIds,
                errorCode: "VALIDATION_ERROR",
                idsLabel: "'asset_ids'/'workflow_ids'",
                traceId,
                operation,
            });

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
                    await assertOwns("project", normalizedProjectId, userId);
                }

                targetWorkflowIds = await this._resolveAllTrashedIds({
                    userId,
                    projectId: normalizedProjectId,
                });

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
                        { statusCode: 400, errorCode: "VALIDATION_ERROR", traceId, operation }
                    );
                }

                const ownedIds = await this._verifyAssetOwnershipBulk(parsed.uniqueIds, userId, req);
                if (!ownedIds || ownedIds.length !== parsed.uniqueIds.length) {
                    throw new CrudServiceError("Workflow not found", {
                        statusCode: 404,
                        errorCode: "NOT_FOUND",
                        traceId,
                        operation,
                    });
                }

                const trashedIds = await findTrashedAssetIds({
                    userId,
                    assetIds: ownedIds,
                    assetRepo: this._assetRepo(),
                });
                const trashedSet = new Set(trashedIds || []);
                if (ownedIds.some((id) => !trashedSet.has(id))) {
                    throw new CrudServiceError(
                        "One or more workflows are not in Trash and cannot be permanently deleted",
                        { statusCode: 400, errorCode: "WORKFLOW_NOT_IN_TRASH", traceId, operation }
                    );
                }
                targetWorkflowIds = ownedIds;
            }

            await this._assertNoInFlightMedia(targetWorkflowIds, {
                contextKey: "workflowIds",
                operation,
            });

            const { deletedIds, deletedMediaCount, storageFailures, effectiveConcurrency } =
                await this._runPermanentDeleteBatch({
                    targetIds: targetWorkflowIds,
                    userId,
                    concurrency,
                    req,
                });

            crudOperationLog({
                traceId,
                operation,
                status: "ok",
                durationMs: Date.now() - start,
                mode: isAllMode ? "all" : "selected",
                count: deletedIds.length,
                deletedMediaCount,
                storageFailureCount: storageFailures.length,
                concurrency: effectiveConcurrency,
            });

            return {
                ok: true,
                deleted_asset_ids: deletedIds,
                deleted_workflow_ids: deletedIds,
                count: deletedIds.length,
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

    async requestDelete({ kind = "asset", id, userId, trash = true, req = null } = {}) {
        const traceId = randomUUID();
        const start = Date.now();
        const shouldMoveToTrash = !(trash === false || String(trash).toLowerCase() === "false");

        try {
            const { assetId: workflowId } = await this._resolveOwnedAssetTarget({
                kind,
                id,
                userId,
                req,
                traceId,
            });

            const mediaStatusMap = await this._getMediaStatusesByWorkflowIds([workflowId]);
            const workflowMedia = mediaStatusMap.get(workflowId) || [];

            if (hasInFlightMedia(workflowMedia)) {
                throw new MediaConflictError("Cannot delete while media is still processing", {
                    context: { workflowId, kind },
                });
            }

            const isFailedOnlyWorkflow = areAllWorkflowMediaFailed(workflowMedia);

            if (shouldMoveToTrash === true && !isFailedOnlyWorkflow) {
                const inserted = await softDeleteAsset({
                    assetId: workflowId,
                    userId,
                    assetRepo: this._assetRepo(),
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
        const cleanIds = normalizeWorkflowIds(ids || asset_ids || assetIds || workflow_ids || workflowIds || []);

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

            await this._assertNoInFlightMedia(ownedIds, {
                contextKey: "workflowIds",
                operation: "requestDeleteMany",
            });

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
                ...(anyTrashed ? { trashed: true } : {}),
            };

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
        this._requireUserId(userId, { operation: "trash.restore" });

        const restored = await restoreAsset({
            assetId: cleanId,
            userId,
            assetRepo: this._assetRepo(),
        });
        if (!restored) {
            throw new CrudServiceError("Workflow not found in trash", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                operation: "trash.restore",
            });
        }

        return { asset_id: cleanId, workflow_id: cleanId, restored: true };
    }

    async restoreAll({ userId, projectId = null, assetIds = null, workflowIds = null } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        this._requireUserId(userId, { traceId, operation: "trash.restoreAll" });

        const requestedIds = Array.isArray(assetIds)
            ? assetIds
            : (Array.isArray(workflowIds) ? workflowIds : null);
        let targetIds = null;

        if (projectId) {
            await assertOwns("project", projectId, userId);
            targetIds = await listTrashedAssetIdsByProject({ projectId, assetRepo: this._assetRepo() });

            if (Array.isArray(requestedIds) && requestedIds.length > 0) {
                const passedIds = normalizeWorkflowIds(requestedIds);
                targetIds = targetIds.filter((id) => passedIds.includes(id));
            }
            if (targetIds.length === 0) {
                return { restored: true, count: 0, asset_ids: [], workflow_ids: [] };
            }
        } else if (Array.isArray(requestedIds)) {
            targetIds = normalizeWorkflowIds(requestedIds);
            if (targetIds.length === 0) {
                return { restored: true, count: 0, asset_ids: [], workflow_ids: [] };
            }
        }

        const restoredIds = await restoreAssets({
            userId,
            assetIds: targetIds,
            assetRepo: this._assetRepo(),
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

    async listTrashed({ userId, projectId = null, limit = 20, cursor = null } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        const operation = "trash.listTrashed";

        this._requireUserId(userId, { traceId, operation });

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

    async restoreOne({ assetId, userId } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        const operation = "trash.restoreOne";

        this._requireUserId(userId, { traceId, operation });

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

        const restoredRow = await restoreAsset({
            assetId: cleanId,
            userId,
            assetRepo: this._assetRepo(),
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
            restoredDto = await this.assetService.getAsset({ assetId: cleanId, userId }).catch(() => null);
        }

        const data = restoredDto || {
            id: restoredRow.id || cleanId,
            project_id: restoredRow.project_id ?? null,
            folder_id: restoredRow.folder_id ?? null,
            name: restoredRow.display_name ?? restoredRow.name ?? "Untitled Asset",
            source_type: restoredRow.source_type ?? "generation",
            favorited: Boolean(restoredRow.favorited),
            primary_media_id: restoredRow.primary_media_id ?? null,
            primary_media_url: restoredRow.primary_media_url ?? null,
            version_count: restoredRow.version_count ?? 0,
            metadata: restoredRow.metadata ?? {},
            created_at: restoredRow.create_time ?? restoredRow.created_at ?? null,
        };

        crudOperationLog({
            traceId,
            operation,
            status: "ok",
            durationMs: Date.now() - start,
            assetId: cleanId,
        });

        return data;
    }

    async restoreBulk({ userId, assetIds, all, projectId = null } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        const operation = "trash.restoreBulk";

        this._requireUserId(userId, { traceId, operation });

        const isAllMode = this._parseBulkMode({
            all,
            hasExplicitIds: assetIds !== undefined,
            errorCode: "INVALID_PARAMETER",
            idsLabel: "'asset_ids'",
            traceId,
            operation,
        });

        let targetIds = null;

        if (isAllMode) {
            const resolvedProjectId = await this._resolveOptionalProjectId(projectId, userId, {
                traceId,
                operation,
            });

            if (resolvedProjectId) {
                targetIds = await listTrashedAssetIdsByProject({
                    projectId: resolvedProjectId,
                    assetRepo: this._assetRepo(),
                });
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

        const restoredIds = await restoreAssets({
            userId,
            assetIds: targetIds,
            assetRepo: this._assetRepo(),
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

    async deleteOne({ assetId, userId } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        const operation = "trash.deleteOne";

        this._requireUserId(userId, { traceId, operation });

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

        const trashedIds = await findTrashedAssetIds({
            userId,
            assetIds: [cleanId],
            assetRepo: this._assetRepo(),
        });
        if (!Array.isArray(trashedIds) || !trashedIds.includes(cleanId)) {
            throw new CrudServiceError("Asset is not in trash and cannot be permanently deleted.", {
                statusCode: 400,
                errorCode: "ASSET_NOT_IN_TRASH",
                code: "asset_not_in_trash",
                traceId,
                operation,
            });
        }

        await this._assertNoInFlightMedia([cleanId], { contextKey: "assetId", operation });

        const deleteRes = await this._deleteAssetDirectly({ assetId: cleanId, userId });
        const reapedMediaCount = Number(
            deleteRes?.reaped_media_count ?? deleteRes?.deletedOrphanCount ?? deleteRes?.deletedMediaCount ?? 0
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

    async deleteBulk({ userId, assetIds, all, projectId = null, concurrency } = {}) {
        const start = Date.now();
        const traceId = randomUUID();
        const operation = "trash.deleteBulk";

        this._requireUserId(userId, { traceId, operation });

        const isAllMode = this._parseBulkMode({
            all,
            hasExplicitIds: assetIds !== undefined,
            errorCode: "INVALID_PARAMETER",
            idsLabel: "'asset_ids'",
            traceId,
            operation,
        });

        let targetAssetIds = [];

        if (isAllMode) {
            const resolvedProjectId = await this._resolveOptionalProjectId(projectId, userId, {
                traceId,
                operation,
            });

            targetAssetIds = await this._resolveAllTrashedIds({
                userId,
                projectId: resolvedProjectId,
            });

            if (targetAssetIds.length === 0) {
                return { deleted_count: 0, asset_ids: [], reaped_media_count: 0 };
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

            const trashedIds = await findTrashedAssetIds({
                userId,
                assetIds: ownedIds,
                assetRepo: this._assetRepo(),
            });
            const trashedSet = new Set(trashedIds || []);
            if (ownedIds.some((id) => !trashedSet.has(id))) {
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

        await this._assertNoInFlightMedia(targetAssetIds, { contextKey: "assetIds", operation });

        const { deletedIds, reapedMediaCount, effectiveConcurrency } =
            await this._runPermanentDeleteBatch({
                targetIds: targetAssetIds,
                userId,
                concurrency,
            });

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
