/**
 * AssetMediaAttachmentService
 * @owns System 4: Media & Storage — Assets
 * Owns owned-source media resolution, atomic media item attachment, and idempotent rollback compensation.
 */
import { randomUUID } from "node:crypto";
import { QuotaError, ValidationError, isWorkflowReferenceQuotaError } from "../../errors.js";
import { crudOperationLog, CrudServiceError, createLogger } from "#shared";

const logger = createLogger("asset_media_attachment");

const getLinkAssetId = (link) => link?.asset_id || link?.assetId || link?.workflow_id || link?.workflowId || null;
const notFoundError = (mediaId) => new CrudServiceError("Media not found", { statusCode: 404, errorCode: "NOT_FOUND", mediaId });
const validationError = (msg) => new ValidationError(msg, { statusCode: 400, code: "VALIDATION_ERROR" });

function buildUploadedMediaPayload(uf, projectId, stepId) {
    const fileSize = uf.file_size ?? uf.sizeBytes ?? uf.size;
    return {
        project_id: projectId,
        url: uf.url,
        step_id: stepId || "upload",
        width: uf.width,
        height: uf.height,
        status: "success",
        ...(uf.media_type !== undefined || uf.mediaType !== undefined ? { media_type: uf.media_type ?? uf.mediaType } : {}),
        ...(uf.mime_type !== undefined || uf.mimeType !== undefined ? { mime_type: uf.mime_type ?? uf.mimeType } : {}),
        ...(fileSize !== undefined ? { file_size: fileSize } : {}),
        ...(uf.duration_ms !== undefined || uf.durationMs !== undefined ? { duration_ms: uf.duration_ms ?? uf.durationMs } : {}),
        ...(uf.fps !== undefined ? { fps: uf.fps } : {}),
        ...(uf.has_audio !== undefined || uf.hasAudio !== undefined ? { has_audio: uf.has_audio ?? uf.hasAudio } : {}),
        ...(uf.codec !== undefined ? { codec: uf.codec } : {}),
        ...(uf.thumbnail_url !== undefined || uf.thumbnailUrl !== undefined ? { thumbnail_url: uf.thumbnail_url ?? uf.thumbnailUrl } : {}),
    };
}

function createRollbackEntry(item) {
    return {
        kind: item.kind, mediaId: null, mediaCreatedInCall: false, linkCreatedInCall: false,
        is_existing: false, unlinked: false, unlinkFailed: false, mediaDeleted: false, discarded: false,
        storageKey: item.kind === "uploaded" ? (item.uploadedFile?.storageKey || null) : null,
    };
}

export class AssetMediaAttachmentService {
    constructor({ db, authService, mediaUploadService }) {
        this.db = db;
        this.authService = authService;
        this.mediaUploadService = mediaUploadService;
    }

    _assetRepo() { return this.db?.assets || this.db?.workflows; }
    _assetMediaRepo() { return this.db?.assetMedia || this.db?.workflowMedia; }

    async _discardStorage(keys = [], { assetId = null, workflowId = null } = {}) {
        const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
        if (uniqueKeys.length === 0) return [];
        try {
            await this.mediaUploadService.discard(uniqueKeys);
            return [];
        } catch (err) {
            crudOperationLog({ operation: "AssetMediaAttachmentService:discardStorage", status: "error", assetId: assetId || workflowId || null, storageKeys: uniqueKeys, message: err?.message });
            return uniqueKeys;
        }
    }

    async _discardUploadedItems(items = [], assetId = null) {
        const uploadedKeys = (items || []).filter((it) => it?.kind === "uploaded" && it?.uploadedFile?.storageKey).map((it) => it.uploadedFile.storageKey);
        return this._discardStorage(uploadedKeys, { assetId });
    }

    async _findSourceMedia(targetId) {
        const repo = this._assetMediaRepo();
        let media = await this.db.media?.findById(targetId).catch(() => null);
        if (!media && typeof repo?.findLatestByAsset === "function") media = await repo.findLatestByAsset(targetId).catch(() => null);
        if (!media && typeof repo?.findMediaByIdOrAsset === "function") media = await repo.findMediaByIdOrAsset(targetId, this.db.media).catch(() => null);
        if (!media && typeof repo?.findByAsset === "function") {
            const rows = await repo.findByAsset(targetId).catch(() => []);
            const candidate = rows.find((m) => m?.url && m.status !== "failed") || rows[0] || null;
            if (candidate) {
                if (!candidate.id && candidate.media_id && typeof this.db.media?.findById === "function") {
                    const hydrated = await this.db.media.findById(candidate.media_id).catch(() => null);
                    media = hydrated ? { ...candidate, ...hydrated } : null;
                } else {
                    media = candidate;
                }
            }
        }
        return media;
    }

    async _checkEntityOwnership(links, repo, idKeys, userId, isProjectOwned, collected) {
        if (!repo || typeof repo.findById !== "function") return false;
        for (const link of links) {
            const entityId = link[idKeys[0]] || link[idKeys[1]];
            if (!entityId) continue;
            const rec = await repo.findById(entityId).catch(() => null);
            if (!rec) continue;
            collected.push(rec);
            if (rec.user_id === userId || (rec.project_id && (await isProjectOwned(rec.project_id)))) return true;
        }
        return false;
    }

    async _resolveProjectIdFromLinks(links, cachedRecords, repo, extractId) {
        const cached = cachedRecords?.find((r) => r?.project_id)?.project_id || null;
        if (cached) return cached;
        if (!repo || typeof repo.findById !== "function") return null;
        for (const link of links) {
            const id = extractId(link);
            if (!id) continue;
            const rec = await repo.findById(id).catch(() => null);
            if (rec?.project_id) return rec.project_id;
        }
        return null;
    }

    async _verifyAssetAuthSafe(assetId, userId, req, operation) {
        try {
            return await this.authService.verifyAssetOwnership(assetId, userId, req);
        } catch (authErr) {
            logger.error({ operation, assetId, userId, error: authErr?.message }, "Asset authorization check threw an error; failing closed");
            return false;
        }
    }

    /**
     * Resolves a media record by mediaId or assetId, verifying ownership and project boundaries.
     * Throws 404 NOT_FOUND on missing or cross-tenant access.
     */
    async resolveOwnedSourceMedia({ mediaId, assetId = null, workflowId = null, userId = null, projectId = null, req = null } = {}) {
        const resolvedAssetId = assetId || workflowId || null;
        if (!userId || userId === "anonymous") throw validationError("userId is required and cannot be anonymous");

        const targetId = mediaId || resolvedAssetId;
        if (!targetId) throw new CrudServiceError("mediaId or assetId is required", { statusCode: 400, errorCode: "VALIDATION_ERROR" });

        const sourceMedia = await this._findSourceMedia(targetId);
        if (!sourceMedia) throw notFoundError(targetId);

        const assetMediaRepo = this._assetMediaRepo();
        const assetRepo = this._assetRepo();
        const [assetLinksRaw, charLinksRaw, elemLinksRaw] = await Promise.all([
            typeof assetMediaRepo?.findByMedia === "function" ? assetMediaRepo.findByMedia(sourceMedia.id).catch(() => []) : [],
            !resolvedAssetId && typeof this.db.characterMedia?.findByMedia === "function" ? this.db.characterMedia.findByMedia(sourceMedia.id).catch(() => []) : [],
            !resolvedAssetId && typeof this.db.elementMedia?.findByMedia === "function" ? this.db.elementMedia.findByMedia(sourceMedia.id).catch(() => []) : [],
        ]);
        const links = Array.isArray(assetLinksRaw) ? assetLinksRaw : [];
        const characterLinks = Array.isArray(charLinksRaw) ? charLinksRaw : [];
        const elementLinks = Array.isArray(elemLinksRaw) ? elemLinksRaw : [];

        if (resolvedAssetId) {
            if (!links.some((l) => getLinkAssetId(l) === resolvedAssetId)) throw notFoundError(sourceMedia.id);
        } else if (links.length === 0 && characterLinks.length === 0 && elementLinks.length === 0) {
            throw notFoundError(sourceMedia.id);
        }

        const linkedAssetId = (resolvedAssetId && getLinkAssetId(links.find((l) => getLinkAssetId(l) === resolvedAssetId))) || getLinkAssetId(links[0]);
        const sourceAsset = linkedAssetId ? await assetRepo?.findById?.(linkedAssetId).catch(() => null) : null;

        let isAuthorized = false;
        const resolvedCharacters = [];
        const resolvedElements = [];

        if (resolvedAssetId) {
            isAuthorized = await this._verifyAssetAuthSafe(resolvedAssetId, userId, req, "resolveOwnedSourceMedia:verifyAssetOwnership");
        } else {
            for (const link of links) {
                const linkAssetId = getLinkAssetId(link);
                if (linkAssetId && (await this._verifyAssetAuthSafe(linkAssetId, userId, req, "resolveOwnedSourceMedia:verifyAssetOwnership"))) {
                    isAuthorized = true;
                    break;
                }
            }

            if (!isAuthorized && (characterLinks.length > 0 || elementLinks.length > 0)) {
                let mediaAuthThrew = false;
                if (typeof this.authService?.verifyMediaOwnership === "function") {
                    try {
                        isAuthorized = await this.authService.verifyMediaOwnership(sourceMedia.id, userId, req);
                    } catch (authErr) {
                        logger.error({ operation: "resolveOwnedSourceMedia:verifyMediaOwnership:error", mediaId: sourceMedia.id, userId, error: authErr?.message }, "Media authorization check threw; failing closed");
                        mediaAuthThrew = true;
                    }
                }

                if (!isAuthorized && !mediaAuthThrew && (!sourceMedia.project_id || typeof this.authService?.verifyMediaOwnership !== "function")) {
                    const isProjectOwned = async (projId) => {
                        if (!projId || typeof this.db.projects?.findByUser !== "function") return false;
                        const owned = await this.db.projects.findByUser(userId, projId).catch(() => null);
                        return Array.isArray(owned) && owned.length > 0;
                    };
                    isAuthorized =
                        (await this._checkEntityOwnership(characterLinks, this.db.characters, ["character_id", "characterId"], userId, isProjectOwned, resolvedCharacters)) ||
                        (await this._checkEntityOwnership(elementLinks, this.db.elements, ["element_id", "elementId"], userId, isProjectOwned, resolvedElements));
                }
            }
        }

        if (!isAuthorized) throw notFoundError(sourceMedia.id);

        let ownerProjectId = sourceMedia.project_id || sourceAsset?.project_id || null;
        if (!ownerProjectId) ownerProjectId = await this._resolveProjectIdFromLinks(links, null, assetRepo, getLinkAssetId);
        if (!ownerProjectId && characterLinks.length > 0) {
            ownerProjectId = await this._resolveProjectIdFromLinks(characterLinks, resolvedCharacters, this.db.characters, (l) => l.character_id || l.characterId);
        }
        if (!ownerProjectId && elementLinks.length > 0) {
            ownerProjectId = await this._resolveProjectIdFromLinks(elementLinks, resolvedElements, this.db.elements, (l) => l.element_id || l.elementId);
        }

        if (projectId && (!ownerProjectId || ownerProjectId !== projectId)) throw notFoundError(sourceMedia.id);
        return sourceMedia;
    }

    async _attachLinkWithQuotaGuard(params) {
        try {
            return await this._assetMediaRepo().attachReferenceMedia(params);
        } catch (attachErr) {
            if (isWorkflowReferenceQuotaError(attachErr)) {
                throw new QuotaError(attachErr.message, { statusCode: 400, code: "LIMIT_EXCEEDED", cause: attachErr });
            }
            throw attachErr;
        }
    }

    async _validateAttachInputs({ targetAssetId, userId, maxAllowed, autoPrimary, items }) {
        const fail = async (err) => {
            await this._discardUploadedItems(items, targetAssetId);
            throw err;
        };
        if (!(maxAllowed === null || (typeof maxAllowed === "number" && Number.isInteger(maxAllowed) && maxAllowed >= 0))) {
            await fail(validationError(`Invalid maxAllowed value (${maxAllowed}): must be null or an integer >= 0.`));
        }
        if (!(autoPrimary === undefined || autoPrimary === null || typeof autoPrimary === "boolean")) {
            await fail(validationError(`Invalid autoPrimary value (${autoPrimary}): must be undefined or a boolean.`));
        }
        if (!targetAssetId || typeof targetAssetId !== "string") await fail(validationError("assetId is required"));
        if (!userId || userId === "anonymous") await fail(validationError("userId is required and cannot be anonymous"));
    }

    /**
     * Atomically attach media items (newly uploaded files and pre-existing Project Cache mediaId items)
     * to an asset container with quota enforcement and automatic rollback.
     */
    async attachMediaItems({ assetId, workflowId, projectId = null, userId, role = "output", parentMediaId = null, maxAllowed, items = [], setPrimary = false, autoPrimary = true, req = null } = {}) {
        const targetAssetId = assetId || workflowId;
        const traceId = randomUUID();
        const start = Date.now();

        await this._validateAttachInputs({ targetAssetId, userId, maxAllowed, autoPrimary, items });

        if (!(await this._verifyAssetAuthSafe(targetAssetId, userId, req, "attachMediaItems:authError"))) {
            await this._discardUploadedItems(items, targetAssetId);
            throw new CrudServiceError("Asset not found", { statusCode: 404, errorCode: "NOT_FOUND", assetId: targetAssetId });
        }

        const resolvedExisting = new Map();
        for (const item of items) {
            if (item.kind !== "existing") continue;
            const sourceAssetId = item.assetId || item.asset_id || item.workflowId || item.workflow_id || null;
            try {
                resolvedExisting.set(item, await this.resolveOwnedSourceMedia({ mediaId: item.mediaId || item.media_id || sourceAssetId, assetId: sourceAssetId, userId, projectId, req }));
            } catch (existingErr) {
                await this._discardUploadedItems(items, targetAssetId);
                throw existingErr;
            }
        }

        const assetMediaRepo = this._assetMediaRepo();
        const assetRepo = this._assetRepo();
        const currentPrimary = await assetMediaRepo?.getPrimaryMedia?.(targetAssetId).catch(() => null);
        const currentAsset = !currentPrimary ? await assetRepo?.findById?.(targetAssetId).catch(() => null) : null;
        const previousPrimaryMediaId = currentPrimary?.media_id || currentPrimary?.id || currentAsset?.primary_media_id || null;

        const rollbackHandle = {
            assetId: targetAssetId, workflowId: targetAssetId, role,
            previousPrimaryMediaId, primaryModified: false, primaryRestored: false, newPrimaryMediaId: null,
            entries: items.map(createRollbackEntry),
        };

        const attached = [];
        try {
            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                const entry = rollbackHandle.entries[i];
                const itemParentId = item.parentMediaId || parentMediaId || null;

                let mediaRecord;
                let storageKey = null;
                if (item.kind === "uploaded") {
                    const uf = item.uploadedFile;
                    mediaRecord = await this.db.media.createMedia(buildUploadedMediaPayload(uf, projectId, item.stepId));
                    entry.mediaId = mediaRecord.id;
                    entry.mediaCreatedInCall = true;
                    storageKey = uf.storageKey;
                } else {
                    mediaRecord = resolvedExisting.get(item);
                }

                const attachRes = await this._attachLinkWithQuotaGuard({
                    assetId: targetAssetId, workflowId: targetAssetId, mediaId: mediaRecord.id, role,
                    ...(itemParentId ? { parentMediaId: itemParentId } : {}), maxAllowed, autoPrimary,
                });

                entry.mediaId = mediaRecord.id;
                entry.linkCreatedInCall = !attachRes.is_existing;
                entry.is_existing = Boolean(attachRes.is_existing);
                attached.push({
                    kind: item.kind === "uploaded" ? "uploaded" : "existing", media: mediaRecord, link: attachRes,
                    is_existing: Boolean(attachRes.is_existing), is_primary: Boolean(attachRes.is_primary), storageKey,
                });
            }

            if (setPrimary && attached.length > 0) {
                const targetMediaId = attached[attached.length - 1].media.id;
                rollbackHandle.primaryModified = true;
                rollbackHandle.newPrimaryMediaId = targetMediaId;
                await assetMediaRepo?.setPrimaryMedia?.({ assetId: targetAssetId, workflowId: targetAssetId, mediaId: targetMediaId });
                if (assetRepo?.updatePrimaryMedia) await assetRepo.updatePrimaryMedia(targetAssetId, targetMediaId).catch(() => null);
            }

            crudOperationLog({ traceId, operation: "AssetMediaAttachmentService:attachMediaItems:success", status: "ok", durationMs: Date.now() - start, assetId: targetAssetId, attachedCount: attached.length });
            return { attached, rollbackHandle };
        } catch (err) {
            const rollbackResult = await this.rollbackAttachedMedia(rollbackHandle, { traceId });
            if (err && typeof err === "object") {
                err.rollbackResult = rollbackResult;
                err.rollbackHandle = rollbackHandle;
            }
            throw err;
        }
    }

    async _restorePrimaryForRollback({ assetId, previousPrimaryMediaId, newPrimaryMediaId, primaryEntry, opTraceId }) {
        const assetMediaRepo = this._assetMediaRepo();
        const assetRepo = this._assetRepo();
        const logPrimaryErr = (message) =>
            crudOperationLog({
                traceId: opTraceId,
                operation: "rollbackAttachedMedia:restorePrimary",
                status: "error",
                assetId,
                mediaId: newPrimaryMediaId,
                storageKey: primaryEntry?.storageKey || null,
                storageKeys: primaryEntry?.storageKey ? [primaryEntry.storageKey] : [],
                previousPrimaryMediaId,
                message,
            });

        try {
            let currentMatches = false;
            if (assetRepo?.conditionalRestorePrimaryMedia) {
                const res = await assetRepo.conditionalRestorePrimaryMedia({ assetId, workflowId: assetId, expectedPrimaryMediaId: newPrimaryMediaId, restorePrimaryMediaId: previousPrimaryMediaId || null }).catch(() => null);
                currentMatches = res?.updated === true;
            } else if (assetRepo?.findById) {
                const rec = await assetRepo.findById(assetId, "primary_media_id").catch(() => null);
                const currentPrimaryId = rec?.primary_media_id || null;
                if (!currentPrimaryId || currentPrimaryId === newPrimaryMediaId) {
                    if (assetRepo?.updatePrimaryMedia) await assetRepo.updatePrimaryMedia(assetId, previousPrimaryMediaId || null).catch(() => null);
                    currentMatches = true;
                }
            }

            if (!currentMatches) {
                logPrimaryErr("Primary restore conditional match not confirmed; media stays attached");
                return { restoredPrimaryMediaId: null, primaryRestoreFailed: true };
            }
            if (previousPrimaryMediaId) {
                await assetMediaRepo?.setPrimaryMedia?.({ assetId, workflowId: assetId, mediaId: previousPrimaryMediaId });
                return { restoredPrimaryMediaId: previousPrimaryMediaId, primaryRestoreFailed: false };
            }
            await assetMediaRepo?.clearPrimaryMedia?.({ assetId, workflowId: assetId }).catch(() => null);
            return { restoredPrimaryMediaId: null, primaryRestoreFailed: false };
        } catch (restoreErr) {
            logPrimaryErr(`Primary restore failed: ${restoreErr?.message}`);
            return { restoredPrimaryMediaId: null, primaryRestoreFailed: true };
        }
    }

    /**
     * Idempotent, non-throwing compensation protocol:
     * 1. Unlinks items where linkCreatedInCall === true
     * 2. Restores or clears primary media if modified in this call
     * 3. Deletes public.media rows for "uploaded" items only
     * 4. Discards storage keys only when media row was confirmed deleted or never created
     */
    async rollbackAttachedMedia(rollbackHandle, { traceId = null } = {}) {
        const opTraceId = traceId || randomUUID();
        const start = Date.now();

        if (!rollbackHandle || !Array.isArray(rollbackHandle.entries)) {
            return { complete: true, unlinkedMediaIds: [], deletedMediaIds: [], discardedStorageKeys: [], skippedStorageKeys: [], discardFailedKeys: [], restoredPrimaryMediaId: null };
        }

        const assetId = rollbackHandle.assetId || rollbackHandle.workflowId;
        const { role, previousPrimaryMediaId, primaryModified, newPrimaryMediaId, entries } = rollbackHandle;
        const assetMediaRepo = this._assetMediaRepo();
        const unlinkedMediaIds = [];
        const deletedMediaIds = [];
        const discardedStorageKeys = [];
        const skippedStorageKeys = [];
        const discardFailedKeys = [];
        let restoredPrimaryMediaId = null;
        let primaryRestoreFailed = false;
        let hasFatalError = false;

        try {
            for (const entry of entries) {
                if (entry.linkCreatedInCall && entry.mediaId && !entry.unlinked) {
                    try {
                        await assetMediaRepo?.unlink?.({ assetId, workflowId: assetId, mediaId: entry.mediaId, role });
                        entry.unlinked = true;
                        unlinkedMediaIds.push(entry.mediaId);
                    } catch (unlinkErr) {
                        entry.unlinkFailed = true;
                        crudOperationLog({ traceId: opTraceId, operation: "rollbackAttachedMedia:unlink", status: "warning", assetId, mediaId: entry.mediaId, message: unlinkErr?.message });
                    }
                }
            }

            if (primaryModified && !rollbackHandle.primaryRestored) {
                const primaryEntry = entries.find((e) => e.mediaId === newPrimaryMediaId);
                const restoreRes = await this._restorePrimaryForRollback({ assetId, previousPrimaryMediaId, newPrimaryMediaId, primaryEntry, opTraceId });
                restoredPrimaryMediaId = restoreRes.restoredPrimaryMediaId;
                primaryRestoreFailed = restoreRes.primaryRestoreFailed;
                rollbackHandle.primaryRestored = true;
            }

            for (const entry of entries) {
                if (entry.kind === "uploaded" && entry.mediaCreatedInCall && entry.mediaId && !entry.mediaDeleted) {
                    if (entry.unlinkFailed || (entry.mediaId === newPrimaryMediaId && primaryRestoreFailed)) {
                        entry.skipDiscard = true;
                        continue;
                    }
                    try {
                        await this.db.media?.deleteById?.(entry.mediaId);
                        entry.mediaDeleted = true;
                        deletedMediaIds.push(entry.mediaId);
                    } catch (delErr) {
                        entry.skipDiscard = true;
                        crudOperationLog({ traceId: opTraceId, operation: "rollbackAttachedMedia:deleteMedia", status: "error", assetId, mediaId: entry.mediaId, storageKey: entry.storageKey, message: `Media deleteById failed; storageKey preserved: ${delErr?.message}` });
                    }
                }
            }

            const keysToDiscard = [];
            for (const entry of entries) {
                if (entry.kind === "uploaded" && entry.storageKey && !entry.discarded) {
                    if ((!entry.mediaCreatedInCall || entry.mediaDeleted === true) && !entry.skipDiscard) {
                        keysToDiscard.push(entry.storageKey);
                        entry.discarded = true;
                        discardedStorageKeys.push(entry.storageKey);
                    } else {
                        skippedStorageKeys.push(entry.storageKey);
                    }
                }
            }

            if (keysToDiscard.length > 0) {
                const failed = await this._discardStorage(keysToDiscard, { assetId });
                if (Array.isArray(failed) && failed.length > 0) discardFailedKeys.push(...failed);
            }
            if (skippedStorageKeys.length > 0) {
                crudOperationLog({ traceId: opTraceId, operation: "attachMediaItems:rollbackSkipDiscard", status: "error", assetId, skippedStorageKeys, message: "Storage discard skipped for items whose media row or unlink was not confirmed" });
            }
        } catch (fatalErr) {
            hasFatalError = true;
            crudOperationLog({ traceId: opTraceId, operation: "rollbackAttachedMedia:fatal", status: "error", message: fatalErr?.message, assetId });
        }

        const anyUnlinkFailed = entries.some((e) => e.unlinkFailed);
        const anyMediaNotDeleted = entries.some((e) => e.kind === "uploaded" && e.mediaCreatedInCall && !e.mediaDeleted);
        const complete = !hasFatalError && !primaryRestoreFailed && !anyUnlinkFailed && !anyMediaNotDeleted && skippedStorageKeys.length === 0;

        crudOperationLog({ traceId: opTraceId, operation: "rollbackAttachedMedia:done", status: "ok", durationMs: Date.now() - start, assetId, complete, unlinkedCount: unlinkedMediaIds.length, deletedCount: deletedMediaIds.length, discardedCount: discardedStorageKeys.length, skippedCount: skippedStorageKeys.length, discardFailedCount: discardFailedKeys.length });
        return { complete, unlinkedMediaIds, deletedMediaIds, discardedStorageKeys, skippedStorageKeys, discardFailedKeys, restoredPrimaryMediaId, primaryRestoreFailed };
    }
}

export default AssetMediaAttachmentService;
