/**
 * WorkflowMediaService
 * @owns System 4: Media & Storage — Assets
 * Dedicated Platform Service owning workflow media associations:
 * - Setting and switching primary media for a workflow
 * - Detaching media variations into independent workflow containers
 * - Deleting single media records and cascading cleanup to storage and workflows
 * - Releasing workflow relations without deleting still-linked media
 * - Deleting orphan media that no longer belongs to any workflow
 *
 * Public methods:
 * - attachMediaItems(options)
 * - rollbackAttachedMedia(rollbackHandle)
 * - resolveOwnedSourceMedia(options)
 * - deleteMedia(options)
 * - releaseMedia(options)
 * - setPrimaryMedia(options)
 * - clearPrimaryMedia(options)
 * - createMediaInWorkflow(options)
 */

import { randomUUID } from "node:crypto";
import { assertMediaUsable } from "./mediaGuards.js";
import { createMediaInWorkflow } from "../db/workflowMediaLinker.js";
import {
    isMediaInFlight,
    hasInFlightMedia,
} from "../../media/tools.js";
import {
    MediaError,
    QuotaError,
    ValidationError,
    MediaConflictError,
    isWorkflowReferenceQuotaError,
} from "../../errors.js";
import { crudOperationLog, CrudServiceError, createLogger } from "#shared";

const logger = createLogger("database");

export class WorkflowMediaService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db                 - Repository map (db.workflows, db.media, db.workflowMedia)
     * @param {Object} deps.storageService      - StorageService instance
     * @param {Object} [deps.authService]       - WorkflowAuthorizationService instance
     * @param {Object} deps.mediaUploadService  - MediaUploadService instance with discard method (required)
     */
    constructor({ db, storageService, authService, mediaUploadService = null } = {}) {
        if (!authService || typeof authService.verifyWorkflowOwnership !== "function") {
            throw new MediaError(
                "MEDIA_CONFIGURATION_ERROR",
                "WorkflowMediaService requires authService with verifyWorkflowOwnership method.",
                { statusCode: 500 }
            );
        }
        if (!mediaUploadService || typeof mediaUploadService.discard !== "function") {
            throw new MediaError(
                "MEDIA_CONFIGURATION_ERROR",
                "WorkflowMediaService requires mediaUploadService with a discard method.",
                { statusCode: 500 }
            );
        }
        if (!db?.workflowMedia || typeof db.workflowMedia.findByMedia !== "function") {
            throw new MediaError(
                "MEDIA_CONFIGURATION_ERROR",
                "WorkflowMediaService requires db.workflowMedia with findByMedia method.",
                { statusCode: 500 }
            );
        }
        this.db = db;
        this.storageService = storageService;
        this.authService = authService;
        this.mediaUploadService = mediaUploadService;
    }

    async _discardStorage(keys = [], { workflowId = null } = {}) {
        const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
        if (uniqueKeys.length === 0) return [];
        try {
            await this.mediaUploadService.discard(uniqueKeys);
            return [];
        } catch (err) {
            crudOperationLog({
                operation: "WorkflowMediaService:discardStorage",
                status: "error",
                workflowId,
                storageKeys: uniqueKeys,
                message: err?.message,
            });
            return uniqueKeys;
        }
    }

    /**
     * Extracts storage keys from uploaded batch items and discards them through mediaUploadService.
     * Invoked during early pre-flight validation failures before DB writes occur.
     */
    async _discardUploadedItems(items = [], workflowId = null) {
        const uploadedKeys = (items || [])
            .filter((it) => it?.kind === "uploaded" && it?.uploadedFile?.storageKey)
            .map((it) => it.uploadedFile.storageKey);
        return this._discardStorage(uploadedKeys, { workflowId });
    }

    /**
     * Link a media record to an asset container strictly in `public.asset_media`.
     */
    async createMediaInWorkflow({
        assetId,
        asset_id,
        workflowId,
        workflow_id,
        mediaId,
        media_id,
        role,
        parentMediaId,
        parent_media_id,
        stepId,
        step_id,
        sourceType,
        source_type,
        workflowType,
        workflow_type,
    } = {}) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        return createMediaInWorkflow(this.db, {
            assetId: resolvedAssetId,
            asset_id: resolvedAssetId,
            workflowId: resolvedAssetId,
            workflow_id: resolvedAssetId,
            mediaId,
            media_id,
            role,
            ...(parentMediaId || parent_media_id ? { parentMediaId: parentMediaId || parent_media_id, parent_media_id: parentMediaId || parent_media_id } : {}),
            stepId,
            step_id,
            sourceType: sourceType || source_type,
            workflowType: workflowType || workflow_type,
            operation: "WorkflowMediaService:createMediaInWorkflow",
        });
    }

    /**
     * Assign media to a workflow strictly via `public.workflow_media` (never updates `media.workflow_id`).
     */
    async assignMediaToWorkflow(params = {}) {
        return this.createMediaInWorkflow(params);
    }

    /**
     * Resolves a media record by mediaId or workflowId, verifying ownership and project boundaries.
     * Throws 404 NOT_FOUND on missing or cross-tenant access.
     */
    async resolveOwnedSourceMedia({ mediaId, assetId = null, workflowId = null, userId = null, projectId = null, req = null } = {}) {
        const resolvedWorkflowId = assetId || workflowId || null;
        if (!userId || userId === "anonymous") {
            throw new ValidationError("userId is required and cannot be anonymous", {
                statusCode: 400,
                code: "VALIDATION_ERROR",
            });
        }

        const targetId = mediaId || resolvedWorkflowId;
        if (!targetId) {
            throw new CrudServiceError("mediaId or workflowId is required", {
                statusCode: 400,
                errorCode: "VALIDATION_ERROR",
            });
        }

        const assetMediaRepo = this.db.assetMedia || this.db.workflowMedia;
        let sourceMedia = await this.db.media?.findById(targetId).catch(() => null);
        let sourceWf = null;
        if (!sourceMedia && typeof assetMediaRepo?.findLatestByWorkflow === "function") {
            sourceMedia = await assetMediaRepo.findLatestByWorkflow(targetId).catch(() => null);
        }
        if (!sourceMedia && typeof assetMediaRepo?.findMediaByIdOrWorkflow === "function") {
            sourceMedia = await assetMediaRepo.findMediaByIdOrWorkflow(targetId, this.db.media).catch(() => null);
        }
        if (!sourceMedia && typeof assetMediaRepo?.findByWorkflow === "function") {
            const wfMedia = await assetMediaRepo.findByWorkflow(targetId).catch(() => []);
            const candidate = wfMedia.find((m) => m?.url && m.status !== "failed") || wfMedia[0] || null;
            if (candidate) {
                if (!candidate.id && candidate.media_id && typeof this.db.media?.findById === "function") {
                    const hydrated = await this.db.media.findById(candidate.media_id).catch(() => null);
                    sourceMedia = hydrated ? { ...candidate, ...hydrated } : null;
                } else {
                    sourceMedia = candidate;
                }
            }
        }
        if (!sourceMedia && typeof this.db.media?.findMediaByIdOrWorkflow === "function") {
            sourceMedia = await this.db.media.findMediaByIdOrWorkflow(targetId).catch(() => null);
        }
        if (!sourceMedia && typeof this.db.media?.findByWorkflow === "function") {
            const wfMedia = await this.db.media.findByWorkflow(targetId).catch(() => []);
            sourceMedia = wfMedia.find((m) => m.url && m.status !== "failed") || wfMedia[0] || null;
        }
        if (!sourceMedia) {
            throw new CrudServiceError("Media not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                mediaId: targetId,
            });
        }

        // Verify junction link presence across workflow_media, character_media, and element_media (fail-closed)
        const [workflowLinksRaw, characterLinksRaw, elementLinksRaw] = await Promise.all([
            typeof this.db.workflowMedia?.findByMedia === "function"
                ? this.db.workflowMedia.findByMedia(sourceMedia.id).catch(() => [])
                : Promise.resolve([]),
            !resolvedWorkflowId && typeof this.db.characterMedia?.findByMedia === "function"
                ? this.db.characterMedia.findByMedia(sourceMedia.id).catch(() => [])
                : Promise.resolve([]),
            !resolvedWorkflowId && typeof this.db.elementMedia?.findByMedia === "function"
                ? this.db.elementMedia.findByMedia(sourceMedia.id).catch(() => [])
                : Promise.resolve([]),
        ]);
        const links = Array.isArray(workflowLinksRaw) ? workflowLinksRaw : [];
        const characterLinks = Array.isArray(characterLinksRaw) ? characterLinksRaw : [];
        const elementLinks = Array.isArray(elementLinksRaw) ? elementLinksRaw : [];

        const getLinkContainerId = (l) => l?.asset_id || l?.assetId || l?.workflow_id || l?.workflowId || null;

        if (resolvedWorkflowId) {
            if (!links.some((l) => getLinkContainerId(l) === resolvedWorkflowId)) {
                throw new CrudServiceError("Media not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    mediaId: sourceMedia.id,
                });
            }
        } else if (links.length === 0 && characterLinks.length === 0 && elementLinks.length === 0) {
            throw new CrudServiceError("Media not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                mediaId: sourceMedia.id,
            });
        }
        const linkedWfId =
            (resolvedWorkflowId && getLinkContainerId(links.find((l) => getLinkContainerId(l) === resolvedWorkflowId))) ||
            getLinkContainerId(links[0]);
        if (!sourceWf && linkedWfId) {
            sourceWf = await this.db.workflows.getWorkflow(linkedWfId).catch(() => null);
        }

        // Ownership verification (fail-closed)
        let isAuthorized = false;
        const resolvedCharacters = [];
        const resolvedElements = [];

        if (resolvedWorkflowId) {
            try {
                isAuthorized = await this.authService.verifyWorkflowOwnership(resolvedWorkflowId, userId, req);
            } catch (authErr) {
                logger.error({
                    operation: "resolveOwnedSourceMedia:verifyWorkflowOwnership:error",
                    workflowId: resolvedWorkflowId,
                    userId,
                    error: authErr?.message,
                }, "Workflow authorization check threw an error; failing closed");
                isAuthorized = false;
            }
        } else {
            // 1. Verify ownership through linked assets via authService
            for (const link of links) {
                const lWfId = getLinkContainerId(link);
                if (!lWfId) continue;
                let wfAuth = false;
                try {
                    wfAuth = await this.authService.verifyWorkflowOwnership(lWfId, userId, req);
                } catch (authErr) {
                    logger.error({
                        operation: "resolveOwnedSourceMedia:verifyWorkflowOwnership:error",
                        linkedWfId: lWfId,
                        userId,
                        error: authErr?.message,
                    }, "Workflow authorization check threw an error; failing closed");
                    wfAuth = false;
                }
                if (wfAuth) {
                    isAuthorized = true;
                    break;
                }
            }

            // 2. For media linked via character_media or element_media, verify via authService.verifyMediaOwnership
            // (falling back to linked entity ownership only when media.project_id is absent or verifyMediaOwnership is unavailable)
            if (!isAuthorized && (characterLinks.length > 0 || elementLinks.length > 0)) {
                let mediaAuthThrew = false;
                if (typeof this.authService?.verifyMediaOwnership === "function") {
                    try {
                        isAuthorized = await this.authService.verifyMediaOwnership(sourceMedia.id, userId, req);
                    } catch (authErr) {
                        logger.error({
                            operation: "resolveOwnedSourceMedia:verifyMediaOwnership:error",
                            mediaId: sourceMedia.id,
                            userId,
                            error: authErr?.message,
                        }, "Media authorization check threw an error; failing closed");
                        isAuthorized = false;
                        mediaAuthThrew = true;
                    }
                }

                const canVerifyViaEntityOwner =
                    !isAuthorized &&
                    !mediaAuthThrew &&
                    (!sourceMedia.project_id || typeof this.authService?.verifyMediaOwnership !== "function");

                if (canVerifyViaEntityOwner) {
                    const isProjectOwned = async (projId) => {
                        if (!projId || typeof this.db.projects?.findByUser !== "function") return false;
                        try {
                            const owned = await this.db.projects.findByUser(userId, projId);
                            return Array.isArray(owned) && owned.length > 0;
                        } catch {
                            return false;
                        }
                    };

                    for (const link of characterLinks) {
                        const charId = link.character_id || link.characterId;
                        if (!charId || typeof this.db.characters?.findById !== "function") continue;
                        const charRec = await this.db.characters.findById(charId).catch(() => null);
                        if (!charRec) continue;
                        resolvedCharacters.push(charRec);
                        if (charRec.user_id === userId || (charRec.project_id && await isProjectOwned(charRec.project_id))) {
                            isAuthorized = true;
                            break;
                        }
                    }

                    if (!isAuthorized) {
                        for (const link of elementLinks) {
                            const elemId = link.element_id || link.elementId;
                            if (!elemId || typeof this.db.elements?.findById !== "function") continue;
                            const elemRec = await this.db.elements.findById(elemId).catch(() => null);
                            if (!elemRec) continue;
                            resolvedElements.push(elemRec);
                            if (elemRec.user_id === userId || (elemRec.project_id && await isProjectOwned(elemRec.project_id))) {
                                isAuthorized = true;
                                break;
                            }
                        }
                    }
                }
            }
        }

        if (!isAuthorized) {
            throw new CrudServiceError("Media not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                mediaId: sourceMedia.id,
            });
        }

        // Project boundary verification: resolve project from media, sourceWf, linked workflows, or linked entities
        let ownerProjectId = sourceMedia.project_id || sourceWf?.project_id || null;
        if (!ownerProjectId && Array.isArray(links)) {
            for (const link of links) {
                const wfId = getLinkContainerId(link);
                if (!wfId) continue;
                const linkedWf = await this.db.workflows.getWorkflow(wfId).catch(() => null);
                if (linkedWf?.project_id) {
                    ownerProjectId = linkedWf.project_id;
                    break;
                }
            }
        }
        if (!ownerProjectId && characterLinks.length > 0) {
            ownerProjectId = resolvedCharacters.find((c) => c?.project_id)?.project_id || null;
            if (!ownerProjectId && typeof this.db.characters?.findById === "function") {
                for (const link of characterLinks) {
                    const charId = link.character_id || link.characterId;
                    if (!charId) continue;
                    const charRec = await this.db.characters.findById(charId).catch(() => null);
                    if (charRec?.project_id) {
                        ownerProjectId = charRec.project_id;
                        break;
                    }
                }
            }
        }
        if (!ownerProjectId && elementLinks.length > 0) {
            ownerProjectId = resolvedElements.find((e) => e?.project_id)?.project_id || null;
            if (!ownerProjectId && typeof this.db.elements?.findById === "function") {
                for (const link of elementLinks) {
                    const elemId = link.element_id || link.elementId;
                    if (!elemId) continue;
                    const elemRec = await this.db.elements.findById(elemId).catch(() => null);
                    if (elemRec?.project_id) {
                        ownerProjectId = elemRec.project_id;
                        break;
                    }
                }
            }
        }

        if (projectId && (!ownerProjectId || ownerProjectId !== projectId)) {
            throw new CrudServiceError("Media not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                mediaId: sourceMedia.id,
            });
        }

        return sourceMedia;
    }

    /**
     * Atomically attach media items (both newly uploaded files and pre-existing Project Cache mediaId items)
     * to a workflow container with authoritative quota enforcement and automatic rollback.
     */
    async attachMediaItems({
        assetId,
        workflowId,
        projectId = null,
        userId,
        role = "output",
        parentMediaId = null,
        maxAllowed,
        items = [],
        setPrimary = false,
        autoPrimary = true,
        req = null,
    } = {}) {
        const targetAssetId = assetId || workflowId;
        workflowId = targetAssetId;
        const traceId = randomUUID();
        const start = Date.now();

        // 1. Validate maxAllowed (must be null or integer >= 0)
        const isAllowedValid = maxAllowed === null || (typeof maxAllowed === "number" && Number.isInteger(maxAllowed) && maxAllowed >= 0);
        if (!isAllowedValid) {
            await this._discardUploadedItems(items, workflowId);
            throw new ValidationError(
                `Invalid maxAllowed value (${maxAllowed}): must be null or an integer >= 0.`,
                { statusCode: 400, code: "VALIDATION_ERROR" }
            );
        }

        // 1b. Validate autoPrimary (must be boolean or undefined)
        const isAutoPrimaryValid = autoPrimary === undefined || autoPrimary === null || typeof autoPrimary === "boolean";
        if (!isAutoPrimaryValid) {
            await this._discardUploadedItems(items, workflowId);
            throw new ValidationError(
                `Invalid autoPrimary value (${autoPrimary}): must be undefined or a boolean.`,
                { statusCode: 400, code: "VALIDATION_ERROR" }
            );
        }

        // 2. Validate workflowId and userId
        if (!workflowId || typeof workflowId !== "string") {
            await this._discardUploadedItems(items, workflowId);
            throw new ValidationError("workflowId is required", { statusCode: 400, code: "VALIDATION_ERROR" });
        }
        if (!userId || userId === "anonymous") {
            await this._discardUploadedItems(items, workflowId);
            throw new ValidationError("userId is required and cannot be anonymous", { statusCode: 400, code: "VALIDATION_ERROR" });
        }

        // 3. Verify workflow ownership
        let isAuthorized = false;
        try {
            isAuthorized = await this.authService.verifyWorkflowOwnership(workflowId, userId, req);
        } catch (authErr) {
            logger.error({
                operation: "attachMediaItems:authError",
                workflowId,
                userId,
                error: authErr?.message,
            }, "Workflow authorization check threw an error; failing closed");
            isAuthorized = false;
        }
        if (!isAuthorized) {
            await this._discardUploadedItems(items, workflowId);
            throw new CrudServiceError("Workflow not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                workflowId,
            });
        }

        // 4. Phase 1 Pre-flight: resolve and validate all "existing" items before ANY createMedia or attach
        const resolvedExisting = new Map();
        for (const item of items) {
            if (item.kind === "existing") {
                const mediaId = item.mediaId || item.media_id;
                const sourceWorkflowId = item.assetId || item.asset_id || item.workflowId || item.workflow_id || null;
                let resolvedMedia;
                try {
                    resolvedMedia = await this.resolveOwnedSourceMedia({
                        mediaId: mediaId || sourceWorkflowId,
                        workflowId: sourceWorkflowId,
                        userId,
                        projectId,
                        req,
                    });
                } catch (existingErr) {
                    await this._discardUploadedItems(items, workflowId);
                    throw existingErr;
                }
                resolvedExisting.set(item, resolvedMedia);
            }
        }

        // 5. Inspect previous primary state before any attachments
        const currentPrimary = await this.db.workflowMedia?.getPrimaryMedia?.(workflowId).catch(() => null);
        const currentWf = !currentPrimary ? await this.db.workflows?.findById?.(workflowId).catch(() => null) : null;
        const previousPrimaryMediaId = currentPrimary?.media_id || currentPrimary?.id || currentWf?.primary_media_id || null;

        // 6. Build rollbackHandle tracking per-item state
        const rollbackHandle = {
            workflowId,
            role,
            previousPrimaryMediaId,
            primaryModified: false,
            primaryRestored: false,
            newPrimaryMediaId: null,
            entries: items.map((item) => ({
                kind: item.kind,
                mediaId: null,
                mediaCreatedInCall: false,
                linkCreatedInCall: false,
                is_existing: false,
                unlinked: false,
                unlinkFailed: false,
                mediaDeleted: false,
                discarded: false,
                storageKey: item.kind === "uploaded" ? (item.uploadedFile?.storageKey || null) : null,
            })),
        };

        const attached = [];
        try {
            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                const entry = rollbackHandle.entries[i];

                if (item.kind === "uploaded") {
                    const uf = item.uploadedFile;
                    const mediaRecord = await this.db.media.createMedia({
                        project_id: projectId,
                        url: uf.url,
                        step_id: item.stepId || "upload",
                        width: uf.width,
                        height: uf.height,
                        status: "success",
                        ...(uf.media_type !== undefined || uf.mediaType !== undefined
                            ? { media_type: uf.media_type ?? uf.mediaType }
                            : {}),
                        ...(uf.mime_type !== undefined || uf.mimeType !== undefined
                            ? { mime_type: uf.mime_type ?? uf.mimeType }
                            : {}),
                        ...(uf.file_size !== undefined || uf.sizeBytes !== undefined || uf.size !== undefined
                            ? { file_size: uf.file_size ?? uf.sizeBytes ?? uf.size }
                            : {}),
                        ...(uf.duration_ms !== undefined || uf.durationMs !== undefined
                            ? { duration_ms: uf.duration_ms ?? uf.durationMs }
                            : {}),
                        ...(uf.fps !== undefined ? { fps: uf.fps } : {}),
                        ...(uf.has_audio !== undefined || uf.hasAudio !== undefined
                            ? { has_audio: uf.has_audio ?? uf.hasAudio }
                            : {}),
                        ...(uf.codec !== undefined ? { codec: uf.codec } : {}),
                        ...(uf.thumbnail_url !== undefined || uf.thumbnailUrl !== undefined
                            ? { thumbnail_url: uf.thumbnail_url ?? uf.thumbnailUrl }
                            : {}),
                    });
                    entry.mediaId = mediaRecord.id;
                    entry.mediaCreatedInCall = true;

                    let attachRes;
                    try {
                        attachRes = await this.db.workflowMedia.attachReferenceMedia({
                            assetId: workflowId,
                            workflowId,
                            mediaId: mediaRecord.id,
                            role,
                            ...(item.parentMediaId || parentMediaId ? { parentMediaId: item.parentMediaId || parentMediaId } : {}),
                            maxAllowed,
                            autoPrimary,
                        });
                    } catch (attachErr) {
                        if (isWorkflowReferenceQuotaError(attachErr)) {
                            throw new QuotaError(attachErr.message, {
                                statusCode: 400,
                                code: "LIMIT_EXCEEDED",
                                cause: attachErr,
                            });
                        }
                        throw attachErr;
                    }

                    entry.linkCreatedInCall = !attachRes.is_existing;
                    entry.is_existing = Boolean(attachRes.is_existing);
                    // RPC auto-primary writes workflow_media.is_primary only (never workflows.primary_media_id);
                    // unlinking the created row in rollback removes it, so no primary restore is tracked here.

                    attached.push({
                        kind: "uploaded",
                        media: mediaRecord,
                        link: attachRes,
                        is_existing: Boolean(attachRes.is_existing),
                        is_primary: Boolean(attachRes.is_primary),
                        storageKey: uf.storageKey,
                    });
                } else {
                    // kind: "existing"
                    const sourceMedia = resolvedExisting.get(item);
                    let attachRes;
                    try {
                        attachRes = await this.db.workflowMedia.attachReferenceMedia({
                            assetId: workflowId,
                            workflowId,
                            mediaId: sourceMedia.id,
                            role,
                            ...(item.parentMediaId || parentMediaId ? { parentMediaId: item.parentMediaId || parentMediaId } : {}),
                            maxAllowed,
                            autoPrimary,
                        });
                    } catch (attachErr) {
                        if (isWorkflowReferenceQuotaError(attachErr)) {
                            throw new QuotaError(attachErr.message, {
                                statusCode: 400,
                                code: "LIMIT_EXCEEDED",
                                cause: attachErr,
                            });
                        }
                        throw attachErr;
                    }

                    entry.mediaId = sourceMedia.id;
                    entry.linkCreatedInCall = !attachRes.is_existing;
                    entry.is_existing = Boolean(attachRes.is_existing);

                    attached.push({
                        kind: "existing",
                        media: sourceMedia,
                        link: attachRes,
                        is_existing: Boolean(attachRes.is_existing),
                        is_primary: Boolean(attachRes.is_primary),
                        storageKey: null,
                    });
                }
            }

            // 7. If setPrimary was requested, switch primary to the last attached item
            if (setPrimary && attached.length > 0) {
                const targetMediaId = attached[attached.length - 1].media.id;
                rollbackHandle.primaryModified = true;
                rollbackHandle.newPrimaryMediaId = targetMediaId;

                await this.db.workflowMedia?.setPrimaryMedia?.({ workflowId, mediaId: targetMediaId });
                if (this.db.workflows?.updatePrimaryMedia) {
                    await this.db.workflows.updatePrimaryMedia(workflowId, targetMediaId).catch(() => null);
                }
            }

            crudOperationLog({
                traceId,
                operation: "WorkflowMediaService:attachMediaItems:success",
                status: "ok",
                durationMs: Date.now() - start,
                workflowId,
                attachedCount: attached.length,
            });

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

    /**
     * Idempotent, non-throwing compensation protocol:
     * 1. Unlinks items where linkCreatedInCall === true (is_existing === false)
     * 2. Restores or clears primary media if modified in this call (before deleting media row)
     * 3. Deletes public.media rows for "uploaded" items only (never pre-existing media)
     * 4. Discards storage keys only when media row was confirmed deleted or never created
     */
    async rollbackAttachedMedia(rollbackHandle, { traceId = null } = {}) {
        const opTraceId = traceId || randomUUID();
        const start = Date.now();

        if (!rollbackHandle || !Array.isArray(rollbackHandle.entries)) {
            return {
                complete: true,
                unlinkedMediaIds: [],
                deletedMediaIds: [],
                discardedStorageKeys: [],
                skippedStorageKeys: [],
                discardFailedKeys: [],
                restoredPrimaryMediaId: null,
            };
        }

        const { workflowId, role, previousPrimaryMediaId, primaryModified, newPrimaryMediaId, entries } = rollbackHandle;

        const unlinkedMediaIds = [];
        const deletedMediaIds = [];
        const discardedStorageKeys = [];
        const skippedStorageKeys = [];
        const discardFailedKeys = [];
        let restoredPrimaryMediaId = null;
        let primaryRestoreFailed = false;
        let hasFatalError = false;

        try {

        // Step 1: Unlink items where a new link was created in this call
        for (const entry of entries) {
            if (entry.linkCreatedInCall && entry.mediaId && !entry.unlinked) {
                try {
                    await this.db.workflowMedia?.unlink?.({
                        workflowId,
                        mediaId: entry.mediaId,
                        role,
                    });
                    entry.unlinked = true;
                    unlinkedMediaIds.push(entry.mediaId);
                } catch (unlinkErr) {
                    entry.unlinkFailed = true;
                    crudOperationLog({
                        traceId: opTraceId,
                        operation: "rollbackAttachedMedia:unlink",
                        status: "warning",
                        workflowId,
                        mediaId: entry.mediaId,
                        message: unlinkErr?.message,
                    });
                }
            }
        }

        // Step 2: Restore or clear primary before deleting media row
        if (primaryModified && !rollbackHandle.primaryRestored) {
            const primaryEntry = entries.find((e) => e.mediaId === newPrimaryMediaId);
            try {
                let currentMatches = false;
                if (this.db.workflows?.conditionalRestorePrimaryMedia) {
                    const res = await this.db.workflows.conditionalRestorePrimaryMedia({
                        workflowId,
                        expectedPrimaryMediaId: newPrimaryMediaId,
                        restorePrimaryMediaId: previousPrimaryMediaId || null,
                    }).catch(() => null);
                    currentMatches = res?.updated === true;
                } else if (this.db.workflows?.findById) {
                    const wf = await this.db.workflows.findById(workflowId, "primary_media_id").catch(() => null);
                    const currentWfPrimary = wf?.primary_media_id || null;
                    if (!currentWfPrimary || currentWfPrimary === newPrimaryMediaId) {
                        if (this.db.workflows?.updatePrimaryMedia) {
                            await this.db.workflows.updatePrimaryMedia(workflowId, previousPrimaryMediaId || null).catch(() => null);
                        }
                        currentMatches = true;
                    }
                } else {
                    currentMatches = false;
                }

                if (currentMatches) {
                    if (previousPrimaryMediaId) {
                        if (this.db.workflowMedia?.setPrimaryMedia) {
                            await this.db.workflowMedia.setPrimaryMedia({ workflowId, mediaId: previousPrimaryMediaId });
                        }
                        restoredPrimaryMediaId = previousPrimaryMediaId;
                    } else {
                        if (this.db.workflowMedia?.clearPrimaryMedia) {
                            await this.db.workflowMedia.clearPrimaryMedia({ workflowId }).catch(() => null);
                        }
                        restoredPrimaryMediaId = null;
                    }
                } else {
                    primaryRestoreFailed = true;
                    restoredPrimaryMediaId = null;
                    crudOperationLog({
                        traceId: opTraceId,
                        operation: "rollbackAttachedMedia:restorePrimary",
                        status: "error",
                        workflowId,
                        mediaId: newPrimaryMediaId,
                        storageKey: primaryEntry?.storageKey || null,
                        storageKeys: primaryEntry?.storageKey ? [primaryEntry.storageKey] : [],
                        previousPrimaryMediaId,
                        message: "Primary restore conditional match not confirmed; media stays attached and counts toward quota",
                    });
                }
                rollbackHandle.primaryRestored = true;
            } catch (restoreErr) {
                primaryRestoreFailed = true;
                crudOperationLog({
                    traceId: opTraceId,
                    operation: "rollbackAttachedMedia:restorePrimary",
                    status: "error",
                    workflowId,
                    mediaId: newPrimaryMediaId,
                    storageKey: primaryEntry?.storageKey || null,
                    storageKeys: primaryEntry?.storageKey ? [primaryEntry.storageKey] : [],
                    previousPrimaryMediaId,
                    message: `Primary restore failed; media stays attached and counts toward quota: ${restoreErr?.message}`,
                });
            }
        }

        // Step 3: Delete media rows (ONLY for "uploaded" items created in this call)
        for (const entry of entries) {
            if (entry.kind === "uploaded" && entry.mediaCreatedInCall && entry.mediaId && !entry.mediaDeleted) {
                // If this entry was the new primary and primary restore failed, or if unlink failed, skip deletion!
                const isFailedPrimary = entry.mediaId === newPrimaryMediaId && primaryRestoreFailed;
                if (entry.unlinkFailed || isFailedPrimary) {
                    entry.skipDiscard = true;
                    continue;
                }

                try {
                    await this.db.media?.deleteById?.(entry.mediaId);
                    entry.mediaDeleted = true;
                    deletedMediaIds.push(entry.mediaId);
                } catch (delErr) {
                    entry.skipDiscard = true;
                    crudOperationLog({
                        traceId: opTraceId,
                        operation: "rollbackAttachedMedia:deleteMedia",
                        status: "error",
                        workflowId,
                        mediaId: entry.mediaId,
                        storageKey: entry.storageKey,
                        message: `Media deleteById failed; storageKey preserved to avoid dangling DB pointer: ${delErr?.message}`,
                    });
                }
            }
        }

        // Step 4: Discard storage keys (ONLY for "uploaded" items confirmed deleted or never created)
        const keysToDiscard = [];
        for (const entry of entries) {
            if (entry.kind === "uploaded" && entry.storageKey && !entry.discarded) {
                const canDiscard = !entry.mediaCreatedInCall || entry.mediaDeleted === true;
                if (canDiscard && !entry.skipDiscard) {
                    keysToDiscard.push(entry.storageKey);
                    entry.discarded = true;
                    discardedStorageKeys.push(entry.storageKey);
                } else {
                    skippedStorageKeys.push(entry.storageKey);
                }
            }
        }

        if (keysToDiscard.length > 0) {
            const failed = await this._discardStorage(keysToDiscard, { workflowId });
            if (Array.isArray(failed) && failed.length > 0) {
                discardFailedKeys.push(...failed);
            }
        }

        if (skippedStorageKeys.length > 0) {
            crudOperationLog({
                traceId: opTraceId,
                operation: "attachMediaItems:rollbackSkipDiscard",
                status: "error",
                workflowId,
                skippedStorageKeys,
                message: "Storage discard skipped for items whose media row or unlink was not confirmed",
            });
        }

        } catch (fatalErr) {
            hasFatalError = true;
            crudOperationLog({
                traceId: opTraceId,
                operation: "rollbackAttachedMedia:fatal",
                status: "error",
                message: fatalErr?.message,
                workflowId,
            });
        }

        const anyUnlinkFailed = entries.some((e) => e.unlinkFailed);
        const anyMediaNotDeleted = entries.some((e) => e.kind === "uploaded" && e.mediaCreatedInCall && !e.mediaDeleted);
        const complete = !hasFatalError &&
            !primaryRestoreFailed &&
            !anyUnlinkFailed &&
            !anyMediaNotDeleted &&
            skippedStorageKeys.length === 0;

        crudOperationLog({
            traceId: opTraceId,
            operation: "rollbackAttachedMedia:done",
            status: "ok",
            durationMs: Date.now() - start,
            workflowId,
            complete,
            unlinkedCount: unlinkedMediaIds.length,
            deletedCount: deletedMediaIds.length,
            discardedCount: discardedStorageKeys.length,
            skippedCount: skippedStorageKeys.length,
            discardFailedCount: discardFailedKeys.length,
        });

        return {
            complete,
            unlinkedMediaIds,
            deletedMediaIds,
            discardedStorageKeys,
            skippedStorageKeys,
            discardFailedKeys,
            restoredPrimaryMediaId,
            primaryRestoreFailed,
        };
    }

    /**
     * Clear the primary media designation for a workflow container.
     */
    async clearPrimaryMedia({ assetId, workflowId, userId, req = null }) {
        workflowId = assetId || workflowId;
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "clearPrimaryMedia", workflowId });

        try {
            if (!workflowId) {
                throw new CrudServiceError("workflowId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "clearPrimaryMedia",
                });
            }

            if (userId && this.authService?.verifyWorkflowOwnership) {
                const wfOk = await this.authService.verifyWorkflowOwnership(workflowId, userId, req);
                if (!wfOk) {
                    crudOperationLog({
                        traceId,
                        operation: "clearPrimaryMedia",
                        status: "error",
                        userId,
                        resourceId: workflowId,
                        resourceType: "workflow",
                        errorCode: "NOT_FOUND",
                        message: "Workflow not found",
                    });
                    throw new CrudServiceError("Workflow not found", {
                        statusCode: 404,
                        errorCode: "NOT_FOUND",
                        traceId,
                        operation: "clearPrimaryMedia",
                    });
                }
            }

            if (this.db.workflowMedia?.clearPrimaryMedia) {
                await this.db.workflowMedia.clearPrimaryMedia({ workflowId });
            }

            crudOperationLog({
                traceId,
                operation: "clearPrimaryMedia",
                status: "ok",
                durationMs: Date.now() - start,
                workflowId,
            });

            return {
                asset_id: workflowId,
                workflow_id: workflowId,
                primary_media_id: null,
                primaryMediaId: null,
                is_primary: false,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "clearPrimaryMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Set the primary media for a workflow container.
     */
    async setPrimaryMedia({ assetId, workflowId, mediaId, userId, req = null }) {
        workflowId = assetId || workflowId;
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "setPrimaryMedia", workflowId, mediaId });

        try {
            if (mediaId === null) {
                return this.clearPrimaryMedia({ workflowId, userId, req });
            }
            if (!mediaId) {
                throw new CrudServiceError("media_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "setPrimaryMedia",
                });
            }

            const [wfOk, mediaOk] = await Promise.all([
                this.authService.verifyWorkflowOwnership(workflowId, userId, req),
                this.authService.verifyMediaOwnership(mediaId, userId, req),
            ]);

            if (!wfOk) {
                crudOperationLog({
                    traceId,
                    operation: "setPrimaryMedia",
                    status: "error",
                    userId,
                    resourceId: workflowId,
                    resourceType: "workflow",
                    errorCode: "NOT_FOUND",
                    message: "Workflow not found",
                });
                throw new CrudServiceError("Workflow not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "setPrimaryMedia",
                });
            }
            if (!mediaOk) {
                crudOperationLog({
                    traceId,
                    operation: "setPrimaryMedia",
                    status: "error",
                    userId,
                    resourceId: mediaId,
                    resourceType: "media",
                    errorCode: "NOT_FOUND",
                    message: "Media not found",
                });
                throw new CrudServiceError("Media not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "setPrimaryMedia",
                });
            }

            await assertMediaUsable({ media_id: mediaId, workflow_id: workflowId }, { allowProcessing: true, db: this.db });

            if (this.db.workflowMedia?.setPrimaryMedia) {
                await this.db.workflowMedia.setPrimaryMedia({ workflowId, mediaId });
            }

            crudOperationLog({
                traceId,
                operation: "setPrimaryMedia",
                status: "ok",
                durationMs: Date.now() - start,
                workflowId,
                mediaId,
            });

            return {
                primary_media_id: mediaId,
                primaryMediaId: mediaId,
                media_id: mediaId,
                asset_id: workflowId,
                workflow_id: workflowId,
                is_primary: true,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "setPrimaryMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Detach a media item into its own independent workflow container.
     */
    async detachMedia({ mediaId, projectId, displayName, userId, req = null }) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "detachMedia", mediaId });

        try {
            if (!mediaId) {
                throw new CrudServiceError("media_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "detachMedia",
                });
            }

            const isAuthorized = await this.authService.verifyMediaOwnership(mediaId, userId, req);
            if (!isAuthorized) {
                crudOperationLog({
                    traceId,
                    operation: "detachMedia",
                    status: "error",
                    userId,
                    resourceId: mediaId,
                    resourceType: "media",
                    errorCode: "NOT_FOUND",
                    message: "Media not found",
                });
                throw new CrudServiceError("Media not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "detachMedia",
                });
            }

            const media = await this.db.media.findById(mediaId);
            if (!media) {
                throw new CrudServiceError("Media not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "detachMedia",
                });
            }

            const status = (media.status || "").toString().toLowerCase();
            if (["processing", "pending", "uploading"].includes(status)) {
                throw new CrudServiceError("Cannot detach media while generation is in progress", {
                    statusCode: 403,
                    errorCode: "MEDIA_BUSY",
                    traceId,
                    operation: "detachMedia",
                });
            }

            let currentWorkflowId = null;
            if (this.db.workflowMedia?.findByMedia) {
                const links = await this.db.workflowMedia.findByMedia(mediaId).catch(() => []);
                currentWorkflowId = links[0]?.asset_id || links[0]?.assetId || links[0]?.workflow_id || links[0]?.workflowId || null;
            }
            const currentWorkflow = currentWorkflowId && this.db.workflows?.findById
                ? await this.db.workflows.findById(currentWorkflowId).catch(() => null)
                : null;

            const inferredProjectId = projectId || media.project_id || currentWorkflow?.project_id;
            const inferredUserId = userId || media.user_id || currentWorkflow?.user_id || null;
            const newName = displayName || currentWorkflow?.display_name || "Detached media";

            // 1. Create new standalone workflow container
            const newWorkflow = await this.db.workflows.createWorkflow({
                project_id: inferredProjectId,
                user_id: inferredUserId,
                display_name: newName,
            });

            // 2. Move workflow_media relation to the new workflow and sync project_id on media
            if (currentWorkflowId && this.db.workflowMedia?.unlink) {
                await this.db.workflowMedia.unlink({
                    workflowId: currentWorkflowId,
                    mediaId,
                }).catch(() => null);
            }
            await createMediaInWorkflow(this.db, {
                workflowId: newWorkflow.id,
                mediaId,
                stepId: media.step_id,
                operation: "detachMedia:linkWorkflowMedia",
            });
            await this.db.media.updateFields(mediaId, {
                project_id: inferredProjectId,
            });

            // 3. Set primary media on the new workflow
            if (this.db.workflowMedia?.setPrimaryMedia) {
                await this.db.workflowMedia.setPrimaryMedia({ workflowId: newWorkflow.id, mediaId });
            }
            const updatedWorkflow = { ...newWorkflow, primary_media_id: mediaId, primaryMediaId: mediaId };

            // 4. If this was the primary media of the old workflow, clear primary pin (never auto-promote)
            if (currentWorkflowId) {
                if (this.db.workflowMedia?.clearPrimaryMedia) {
                    await this.db.workflowMedia.clearPrimaryMedia({ workflowId: currentWorkflowId }).catch(() => null);
                }
                if (this.db.workflows?.updatePrimaryMedia) {
                    await this.db.workflows.updatePrimaryMedia(currentWorkflowId, null).catch(() => null);
                }
            }

            crudOperationLog({
                traceId,
                operation: "detachMedia",
                status: "ok",
                durationMs: Date.now() - start,
                mediaId,
                newWorkflowId: newWorkflow.id,
            });

            return { workflow: updatedWorkflow };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "detachMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Deletes a media row, its generation_config_reference rows, and its storage object.
     */
    async _deleteOrphanMedia(media) {
        if (!media?.id) return false;

        await this.db.media.deleteById(media.id);

        if (media.url) {
            await this.storageService.deleteByUrl(media.url).catch((storageErr) => {
                logger.warn(
                    {
                        mediaId: media.id,
                        storagePath: sanitizeStoragePath(media.url),
                        message: storageErr.message,
                    },
                    "orphan media: storage delete notice"
                );
            });
        }

        return true;
    }

    /**
     * Checks whether a workflow currently owns any in-flight media (processing/pending/queued/etc.)
     * and throws MediaConflictError (409, MEDIA_PROCESSING) before any mutation occurs.
     *
     * Priority:
     *   1. db.workflowMedia.findMediaStatusesByWorkflowIds
     *   2. db.media.findMediaStatusesByWorkflowIds
     *   3. db.media.findByWorkflow
     *
     * Propagates repository errors (fail-closed) so transient DB faults never permit deleting
     * in-flight media, while gracefully no-oping on minimal mock DBs that expose none of these methods.
     */
    async assertWorkflowMediaNotInFlight(workflowId) {
        if (!workflowId) return;

        const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia;
        let statusItems = null;
        if (typeof assetMediaRepo?.findMediaStatusesByWorkflowIds === "function") {
            const statusMap = await assetMediaRepo.findMediaStatusesByWorkflowIds([workflowId]);
            statusItems = statusMap instanceof Map ? (statusMap.get(workflowId) || []) : [];
        } else if (typeof assetMediaRepo?.findByWorkflow === "function") {
            const rows = await assetMediaRepo.findByWorkflow(workflowId);
            if (
                Array.isArray(rows) &&
                rows.length > 0 &&
                rows.every((r) => r?.status === undefined && !r?.url) &&
                typeof this.db?.media?.findByWorkflow === "function"
            ) {
                const hydratedRows = await this.db.media.findByWorkflow(workflowId);
                statusItems = Array.isArray(hydratedRows) ? hydratedRows : [];
            } else {
                statusItems = Array.isArray(rows) ? rows : [];
            }
        } else if (typeof this.db?.media?.findMediaStatusesByWorkflowIds === "function") {
            const statusMap = await this.db.media.findMediaStatusesByWorkflowIds([workflowId]);
            statusItems = statusMap instanceof Map ? (statusMap.get(workflowId) || []) : [];
        } else if (typeof this.db?.media?.findByWorkflow === "function") {
            const rows = await this.db.media.findByWorkflow(workflowId);
            statusItems = Array.isArray(rows) ? rows : [];
        }

        if (hasInFlightMedia(statusItems)) {
            throw new MediaConflictError("Cannot delete workflow while media is still processing", {
                context: { workflowId },
            });
        }
    }

    /**
     * Removes every workflow_media link for a workflow. Does not delete the workflow.
     * Media that still belongs to another workflow is kept.
     * Media with no remaining workflow is deleted (row + storage).
     */
    async releaseWorkflowMedia({ assetId, workflowId }) {
        workflowId = assetId || workflowId;
        if (!workflowId) {
            return { unlinkedMediaIds: [], deletedOrphanIds: [] };
        }

        await this.assertWorkflowMediaNotInFlight(workflowId);

        const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia;
        let mediaItems = [];
        if (typeof assetMediaRepo?.findByWorkflow === "function") {
            const rawItems = await assetMediaRepo.findByWorkflow(workflowId).catch(() => []);
            if (
                Array.isArray(rawItems) &&
                rawItems.length > 0 &&
                rawItems.every((m) => !m?.id && m?.media_id) &&
                typeof this.db?.media?.findByWorkflow === "function"
            ) {
                mediaItems = await this.db.media.findByWorkflow(workflowId).catch(() => []);
            } else {
                mediaItems = (rawItems || []).map((m) => (m && !m.id && m.media_id ? { ...m, id: m.media_id } : m));
            }
        } else if (typeof this.db?.media?.findByWorkflow === "function") {
            mediaItems = await this.db.media.findByWorkflow(workflowId).catch(() => []);
        }

        const unlinkedMediaIds = [...new Set(mediaItems.map((m) => m.id).filter(Boolean))];

        if (this.db.workflows?.updatePrimaryMedia) {
            await this.db.workflows.updatePrimaryMedia(workflowId, null).catch(() => null);
        }

        const deletedOrphanIds = [];

        // Atomic unlink-and-reap protocol per media item (3-table cross-junction safe)
        if (typeof this.db.workflowMedia?.unlinkAndReapOrphan === "function") {
            for (const media of mediaItems) {
                if (!media?.id) continue;
                const reapParams = {
                    assetId: workflowId,
                    workflowId,
                    mediaId: media.id,
                    ...(this.db.characterMedia ? { characterMediaRepo: this.db.characterMedia } : {}),
                    ...(this.db.elementMedia ? { elementMediaRepo: this.db.elementMedia } : {}),
                };
                const reapResult = await this.db.workflowMedia.unlinkAndReapOrphan(reapParams);
                if (reapResult?.unlinked) {
                    let isOrphan = Boolean(reapResult.is_orphan);
                    if (isOrphan && (this.db.characterMedia || this.db.elementMedia)) {
                        const entityLinks = await this._countEntityJunctionLinks(media.id, { failClosed: true });
                        if (entityLinks > 0) {
                            isOrphan = false;
                        }
                    }
                    if (isOrphan) {
                        deletedOrphanIds.push(media.id);
                        if (this.db.media?.deleteById) {
                            await this.db.media.deleteById(media.id).catch(() => null);
                        }
                        const storageUrl = reapResult.storage_url || media.url;
                        if (storageUrl && this.storageService?.deleteByUrl) {
                            await this.storageService.deleteByUrl(storageUrl).catch((storageErr) => {
                                logger.warn(
                                    { mediaId: media.id, storagePath: sanitizeStoragePath(storageUrl), message: storageErr.message },
                                    "releaseWorkflowMedia: storage delete notice"
                                );
                            });
                        }
                    }
                }
            }
            // Cleanup any residual workflow associations without media items
            if (this.db.workflowMedia?.unlinkByWorkflow) {
                await this.db.workflowMedia.unlinkByWorkflow(workflowId).catch(() => null);
            }
            return { unlinkedMediaIds, deletedOrphanIds };
        }

        // Legacy sequential fallback for minimal mock harnesses (counts across all 3 junction tables)
        if (this.db.workflowMedia?.unlinkByWorkflow) {
            await this.db.workflowMedia.unlinkByWorkflow(workflowId);
        }
        for (const media of mediaItems) {
            if (!media?.id) continue;

            const remainingLinks = await this._countAllJunctionLinks(media.id, { failClosed: true });

            if (remainingLinks > 0) {
                continue;
            }

            await this._deleteOrphanMedia(media);
            deletedOrphanIds.push(media.id);
        }

        return { unlinkedMediaIds, deletedOrphanIds };
    }

    /**
     * Dry-run review utility that inspects candidate media rows against `workflow_media`,
     * `character_media`, and `element_media` and lists candidate orphan media IDs and
     * sanitized storage paths without performing any deletions.
     *
     * Safety gate: Strictly read-only (`dryRun: true`). Never mutates DB or storage.
     */
    async scanOrphanMediaDryRun({ projectId = null, limit = 500 } = {}) {
        let candidates = [];

        if (typeof this.db.media?.listAll === "function") {
            candidates = await this.db.media.listAll({ projectId, limit }).catch(() => []);
        } else if (projectId && typeof this.db.media?.findByProject === "function") {
            const res = await this.db.media.findByProject(projectId, { limit }).catch(() => []);
            candidates = Array.isArray(res) ? res : (res?.data || []);
        }

        const orphanMediaIds = [];
        const orphanStoragePaths = [];

        for (const media of candidates) {
            if (!media?.id) continue;

            const linkCount = await this._countAllJunctionLinks(media.id, { failClosed: true });

            if (linkCount === 0) {
                orphanMediaIds.push(media.id);
                if (media.url) {
                    const cleanPath = sanitizeStoragePath(media.url);
                    if (cleanPath) {
                        orphanStoragePaths.push(cleanPath);
                    }
                }
            }
        }

        return {
            dryRun: true,
            orphanMediaIds,
            orphanStoragePaths,
            count: orphanMediaIds.length,
        };
    }

    /**
     * Delete a single media record, clean up its storage file, and update workflow status.
     *
     * When `workflowId` is supplied the method removes only the specific
     * workflow_media association.  The media row and storage file are deleted
     * only when no associations remain anywhere (orphan check).  When
     * `workflowId` is NOT supplied (legacy behaviour via DELETE /workflows/media/:id)
     * ALL associations are removed before the orphan check.
     */
    async deleteMedia({ mediaId, assetId = null, workflowId = null, userId, req = null }) {
        workflowId = assetId || workflowId;
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "deleteMedia", mediaId, workflowId });

        try {
            if (!mediaId) {
                throw new CrudServiceError("media_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "deleteMedia",
                });
            }

            // Cross-tenant refusal on mediaId: verify media ownership first so foreign media access returns 404
            // without leaking whether workflow context was present.
            if (userId && this.authService?.verifyMediaOwnership) {
                const mediaAuthorized = await this.authService.verifyMediaOwnership(mediaId, userId, req).catch(() => false);
                if (!mediaAuthorized) {
                    crudOperationLog({
                        traceId,
                        operation: "deleteMedia",
                        status: "error",
                        userId,
                        resourceId: mediaId,
                        resourceType: "media",
                        errorCode: "NOT_FOUND",
                        message: "Media not found",
                    });
                    throw new CrudServiceError("Media not found", {
                        statusCode: 404,
                        errorCode: "NOT_FOUND",
                        traceId,
                        operation: "deleteMedia",
                    });
                }
            }

            if (!workflowId) {
                throw new CrudServiceError("workflow_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "deleteMedia",
                });
            }

            if (userId && this.authService?.verifyWorkflowOwnership) {
                const wfAuthorized = await this.authService.verifyWorkflowOwnership(workflowId, userId, req).catch(() => false);
                if (!wfAuthorized) {
                    crudOperationLog({
                        traceId,
                        operation: "deleteMedia",
                        status: "error",
                        userId,
                        resourceId: workflowId,
                        resourceType: "workflow",
                        errorCode: "NOT_FOUND",
                        message: "Workflow not found",
                    });
                    throw new CrudServiceError("Workflow not found", {
                        statusCode: 404,
                        errorCode: "NOT_FOUND",
                        traceId,
                        operation: "deleteMedia",
                    });
                }
            }

            const mediaRec = await this.db.media.findById(mediaId, "id, url, status");

            if (isMediaInFlight(mediaRec)) {
                throw new MediaConflictError("Cannot delete media while it is still processing", {
                    context: { mediaId, workflowId, status: mediaRec?.status },
                });
            }

            // Collect existing links BEFORE unlinking so we know which workflow
            // containers may become empty afterward.
            const existingLinks = this.db.workflowMedia?.findByMedia
                ? await this.db.workflowMedia.findByMedia(mediaId).catch(() => [])
                : [];
            const affectedWorkflowIds = [
                ...new Set(
                    existingLinks
                        .map((row) => row?.asset_id || row?.assetId || row?.workflow_id || row?.workflowId)
                        .filter(Boolean)
                ),
            ];

            let isOrphan = false;
            let storageUrlToDelete = null;

            // 1. Atomic unlink and orphan evaluation in single transaction (concurrency-safe path)
            if (typeof this.db.workflowMedia?.unlinkAndReapOrphan !== "function") {
                throw new CrudServiceError("Media deletion service temporarily unavailable: atomic cleanup RPC is not installed", {
                    statusCode: 503,
                    errorCode: "SERVICE_UNAVAILABLE",
                    traceId,
                    operation: "deleteMedia",
                });
            }

            let reapResult;
            try {
                const reapParams = {
                    assetId: workflowId,
                    workflowId,
                    mediaId,
                    ...(this.db.characterMedia ? { characterMediaRepo: this.db.characterMedia } : {}),
                    ...(this.db.elementMedia ? { elementMediaRepo: this.db.elementMedia } : {}),
                };
                reapResult = await this.db.workflowMedia.unlinkAndReapOrphan(reapParams);
            } catch (err) {
                if (err.code === "RPC_UNAVAILABLE" || err.statusCode === 503) {
                    throw new CrudServiceError("Media deletion service temporarily unavailable: atomic cleanup RPC is not installed", {
                        statusCode: 503,
                        errorCode: "SERVICE_UNAVAILABLE",
                        traceId,
                        operation: "deleteMedia",
                    });
                }
                throw err;
            }

            if (!reapResult?.unlinked) {
                // Relation was already unlinked or media already removed concurrently
                return {
                    deleted: false,
                    media: null,
                    workflow_deleted: false,
                    next_primary_media_id: null,
                };
            }

            isOrphan = Boolean(reapResult.is_orphan);
            if (isOrphan && (this.db.characterMedia || this.db.elementMedia)) {
                const entityLinks = await this._countEntityJunctionLinks(mediaId, { failClosed: true });
                if (entityLinks > 0) {
                    isOrphan = false;
                }
            }
            storageUrlToDelete = reapResult.storage_url || mediaRec?.url || null;

            // 2. Only delete the media record and storage when it has become a true orphan.
            if (!isOrphan) {
                crudOperationLog({
                    traceId,
                    operation: "deleteMedia",
                    status: "ok",
                    durationMs: Date.now() - start,
                    mediaId,
                    workflowId,
                    workflowDeleted: false,
                    note: "media preserved — still linked elsewhere",
                });

                // Check if the targeted workflow container should be cleaned up or primary_media cleared
                let workflowDeleted = false;
                if (workflowId && this.db.workflows) {
                    const remainingWfMedia = this.db.workflowMedia?.findByWorkflow
                        ? await this.db.workflowMedia.findByWorkflow(workflowId).catch(() => [])
                        : [];
                    if (remainingWfMedia.length === 0) {
                        if (this.db.workflows?.deleteById) {
                            await this.db.workflows.deleteById(workflowId).catch((wfErr) => {
                                logger.warn({ workflowId, message: wfErr.message }, "deleteMedia: delete workflow notice");
                            });
                            workflowDeleted = true;
                        }
                    } else if (this.db.workflows?.updatePrimaryMedia) {
                        const currentPrimary = await this.db.workflowMedia?.getPrimaryMedia?.(workflowId).catch(() => null);
                        const currentPrimaryId = currentPrimary?.media_id || currentPrimary?.id || null;
                        if (currentPrimaryId === mediaId) {
                            await this.db.workflows.updatePrimaryMedia(workflowId, null).catch(() => null);
                        }
                    }
                }

                return {
                    deleted: false,
                    media: null,
                    workflow_deleted: workflowDeleted,
                    next_primary_media_id: null,
                };
            }

            // 3. Delete media record (only reached when isOrphan === true)
            // Note: If unlinkAndReapOrphan ran via RPC, the media record was already deleted in PostgreSQL.
            // If deleteById exists, ensure DB state is cleaned up in memory/mocks as well.
            let deleted = null;
            if (this.db.media?.deleteById) {
                deleted = await this.db.media.deleteById(mediaId).catch(() => null);
            }

            // 4. Delete storage file only if this media is now a true orphan
            if (isOrphan && storageUrlToDelete) {
                await this.storageService.deleteByUrl(storageUrlToDelete).catch((storageErr) => {
                    logger.warn(
                        {
                            mediaId,
                            storagePath: sanitizeStoragePath(storageUrlToDelete),
                            message: storageErr.message,
                        },
                        "deleteMedia: storage delete notice"
                    );
                });
            }

            let workflowDeleted = false;
            const nextPrimaryMediaId = null;

            // 6. Check remaining media on affected workflow containers
            const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia;
            for (const wfId of affectedWorkflowIds) {
                const remainingMedia =
                    typeof assetMediaRepo?.findByWorkflow === "function"
                        ? await assetMediaRepo.findByWorkflow(wfId).catch(() => [])
                        : typeof this.db?.media?.findByWorkflow === "function"
                            ? await this.db.media.findByWorkflow(wfId).catch(() => [])
                            : [];

                if (!remainingMedia || remainingMedia.length === 0) {
                    if (this.db.workflows?.deleteById) {
                        await this.db.workflows.deleteById(wfId).catch((wfErr) => {
                            logger.warn({ workflowId: wfId, message: wfErr.message }, "deleteMedia: delete workflow notice");
                        });
                    }
                    workflowDeleted = true;
                } else {
                    if (this.db.workflowMedia?.clearPrimaryMedia) {
                        await this.db.workflowMedia.clearPrimaryMedia({ workflowId: wfId }).catch(() => null);
                    }
                    if (this.db.workflows?.updatePrimaryMedia) {
                        await this.db.workflows.updatePrimaryMedia(wfId, null).catch(() => null);
                    }
                }
            }

            crudOperationLog({
                traceId,
                operation: "deleteMedia",
                status: "ok",
                durationMs: Date.now() - start,
                mediaId,
                workflowDeleted,
            });

            return {
                deleted: true,
                media: deleted,
                workflow_deleted: workflowDeleted,
                next_primary_media_id: nextPrimaryMediaId,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "deleteMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Counts remaining links for a media row across decoupled entity junction tables
     * (`character_media` and `element_media`). When `failClosed` is true, repository
     * errors conservatively return 1 so live media is never prematurely reaped.
     */
    async _countEntityJunctionLinks(mediaId, { failClosed = false } = {}) {
        if (!mediaId) return 0;
        let total = 0;
        for (const repo of [this.db.characterMedia, this.db.elementMedia]) {
            if (!repo) continue;
            try {
                if (typeof repo.countLinksForMedia === "function") {
                    total += Number(await repo.countLinksForMedia(mediaId)) || 0;
                } else if (typeof repo.findByMedia === "function") {
                    const rows = await repo.findByMedia(mediaId);
                    total += Array.isArray(rows) ? rows.length : 0;
                }
            } catch (err) {
                logger.warn(
                    { mediaId, message: err?.message },
                    "WorkflowMediaService: entity junction link count failed"
                );
                if (failClosed) {
                    return 1;
                }
            }
        }
        return total;
    }

    /**
     * Counts remaining links for a media row across all three junction tables
     * (`workflow_media`, `character_media`, `element_media`).
     */
    async _countAllJunctionLinks(mediaId, { failClosed = false } = {}) {
        if (!mediaId) return 0;
        const hasEntityRepos = Boolean(this.db.characterMedia || this.db.elementMedia);
        let workflowCount = 0;
        try {
            if (typeof this.db.workflowMedia?.countLinksForMedia === "function") {
                workflowCount = hasEntityRepos
                    ? Number(await this.db.workflowMedia.countLinksForMedia(mediaId, { workflowOnly: true })) || 0
                    : Number(await this.db.workflowMedia.countLinksForMedia(mediaId)) || 0;
            } else if (typeof this.db.workflowMedia?.findByMedia === "function") {
                const links = await this.db.workflowMedia.findByMedia(mediaId);
                workflowCount = Array.isArray(links) ? links.length : 0;
            }
        } catch (err) {
            logger.warn(
                { mediaId, message: err?.message },
                "WorkflowMediaService: workflow junction link count failed"
            );
            if (failClosed) {
                return 1;
            }
        }
        const entityCount = hasEntityRepos
            ? await this._countEntityJunctionLinks(mediaId, { failClosed })
            : 0;
        return workflowCount + entityCount;
    }
}

/**
 * Strips query parameters, hash fragments, and host origins from a storage URL
 * so that signed tokens (`?token=...`) are never leaked in logs or dry-run reports.
 */
export function sanitizeStoragePath(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    const trimmed = rawUrl.trim();
    if (!trimmed) return "";
    try {
        if (/^https?:\/\//i.test(trimmed)) {
            const parsed = new URL(trimmed);
            return parsed.pathname || "";
        }
    } catch {
        // Fallback to query/hash stripping below
    }
    return trimmed.split(/[?#]/)[0];
}

export default WorkflowMediaService;
