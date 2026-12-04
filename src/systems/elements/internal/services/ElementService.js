/**
 * @owns System 7: Elements
 * ElementService
 * Application / Domain Service for standalone AI Elements (decoupled from `public.workflow`).
 *
 * Clean Architecture Boundary:
 *   - Orchestrates standalone Element lifecycle: create, read, update, favorite toggle, cover switch, delete, prompt-building.
 *   - Coordinates with ElementMediaService & ElementMediaRepository (`public.element_media`).
 *   - `element_media.is_primary` (+ `element.primary_media_id`) is the single source of truth for Element Cover.
 *   - Reference images are dynamically derived from `element_media`.
 *   - Zero reads/writes to `public.workflow` or `public.workflow_media`.
 */

import { randomUUID } from "node:crypto";
import { crudOperationLog, CrudServiceError, createLogger } from "#shared";
import { assertOwns } from "#identity/tools";
import { elementRepository } from "../db/ElementRepository.js";
import { elementMediaRepository } from "../db/ElementMediaRepository.js";
import { MediaRepository } from "#media/tools";
import { ElementMediaService } from "./ElementMediaService.js";
import { ElementAnalysisService } from "./ElementAnalysisService.js";
import promptBuilderProService, { extractElementTokens } from "./promptBuilderProService.js";
import { ElementsError } from "../errors.js";

const logger = createLogger("elements:service");

// ─── Default repos (singleton fallbacks) ──────────────────────────────────────

const defaultMediaRepo = new MediaRepository();

// ─── Input validation ──────────────────────────────────────────────────────────

function validateCreateInputs({ name, projectId, project_id }) {
    const pId = projectId || project_id;
    if (!pId) {
        throw new CrudServiceError("projectId is required to create an element", {
            statusCode: 400, errorCode: "VALIDATION_ERROR", operation: "createElement",
        });
    }
    if (!name || typeof name !== "string" || !name.trim()) {
        throw new CrudServiceError("Element name is required", {
            statusCode: 400, errorCode: "VALIDATION_ERROR", operation: "createElement",
        });
    }
}

// ─── Service class ─────────────────────────────────────────────────────────────

export class ElementService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db                 - { elements, elementMedia, media }
     * @param {Object} deps.mediaService       - ElementMediaService instance (required)
     * @param {Object} [deps.analysisService]  - ElementAnalysisService instance
     * @param {Object} [deps.storageService]   - Optional StorageService (falls back to mediaService.storageService)
     * @param {Function} [deps.assertOwns]     - Ownership assertion function
     */
    constructor({
        db,
        mediaService = null,
        elementMediaService = null,
        analysisService = null,
        storageService = null,
        assertOwns: assertOwnsFn = assertOwns,
    } = {}) {
        this.db = {
            elements:     db?.elements     || elementRepository,
            elementMedia: db?.elementMedia || elementMediaRepository,
            media:        db?.media        || defaultMediaRepo,
        };
        const resolvedMediaService = mediaService || elementMediaService;
        if (!resolvedMediaService) {
            throw new ElementsError(
                "ELEMENTS_CONFIGURATION_ERROR",
                "ElementService requires mediaService (ElementMediaService)",
                { statusCode: 500, category: "SERVER_FAULT" }
            );
        }
        this.mediaService    = resolvedMediaService;
        this.storageService  = storageService || resolvedMediaService.storageService || null;
        this.analysisService = analysisService || new ElementAnalysisService({
            elementRepo: this.db.elements,
            elementMediaRepo: this.db.elementMedia,
            mediaRepo: this.db.media,
        });
        this.assertOwns      = assertOwnsFn || assertOwns;
    }

    async _resolveLinkMediaUrl(link) {
        if (!link) return null;
        if (link.url) return link.url;
        const mediaId = link.media_id || link.id;
        if (mediaId && typeof this.db.media?.findById === "function") {
            const mediaRec = await this.db.media.findById(mediaId).catch(() => null);
            return mediaRec?.url || null;
        }
        return null;
    }

    async _hydrateElementLinks(links = []) {
        if (!Array.isArray(links) || links.length === 0) return [];
        const hydrated = [];
        for (const link of links) {
            if (!link) continue;
            if (link.url) {
                hydrated.push(link);
                continue;
            }
            const mediaId = link.media_id || link.id;
            if (mediaId && typeof this.db.media?.findById === "function") {
                const mediaRec = await this.db.media.findById(mediaId).catch(() => null);
                if (mediaRec) {
                    hydrated.push({
                        ...mediaRec,
                        ...link,
                        id: mediaRec.id || mediaId,
                        url: mediaRec.url || null,
                    });
                    continue;
                }
            }
            hydrated.push(link);
        }
        return hydrated;
    }

    // ── CREATE ─────────────────────────────────────────────────────────────────

    /**
     * Create and persist a standalone Element in `public.element` (zero workflow container).
     * Initial images are optional; if supplied, they are attached via `element_media`.
     */
    async createElement({ name, description, projectId, project_id, tags = [], userId, element_type, type, images, imageUrls, sourceImages }) {
        const traceId     = randomUUID();
        const start       = Date.now();
        const pId         = projectId || project_id;
        const elementType = element_type || type || "object";

        crudOperationLog({ traceId, operation: "createElement:start", name, projectId: pId, elementType });

        try {
            validateCreateInputs({ name, projectId: pId });

            if (!userId || userId === "anonymous") {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401, errorCode: "UNAUTHORIZED", operation: "createElement",
                });
            }

            await this.assertOwns("project", pId, userId);

            const initialImages = Array.isArray(images)
                ? images
                : (Array.isArray(imageUrls) ? imageUrls : (Array.isArray(sourceImages) ? sourceImages : []));

            if (initialImages.length > 6) {
                throw new CrudServiceError("Maximum 6 reference images allowed", {
                    statusCode: 400, errorCode: "VALIDATION_ERROR", operation: "createElement",
                });
            }

            // 1. Persist standalone element record directly (no ELEMENT_SHEET workflow row!)
            const element = await this.db.elements.create({
                user_id:      userId,
                project_id:   pId,
                workflow_id:  null,
                name:         name.trim(),
                element_type: elementType,
                description:  description?.trim() || null,
                is_favorited: false,
                tags,
            });

            // 2. Attach initial images if provided
            const mediaRecords = [];
            let primaryMedia = null;
            const storageUrls = [];

            if (initialImages.length > 0 && this.mediaService?.addReferenceMedia) {
                for (let i = 0; i < initialImages.length; i++) {
                    const added = await this.mediaService.addReferenceMedia({
                        elementId: element.id,
                        source: initialImages[i],
                        projectId: pId,
                        userId,
                    });
                    if (added?.media) {
                        mediaRecords.push(added.media);
                        if (i === 0) primaryMedia = added.media;
                        if (added.url || added.media.url) storageUrls.push(added.url || added.media.url);
                    }
                }
            }

            // 3. Background vision analysis if initial images were attached
            if (this.analysisService && storageUrls.length > 0) {
                this.analysisService
                    .analyzeElement({
                        projectId: pId,
                        elementId: element.id,
                        imageUrls: storageUrls,
                        elementName: name.trim(),
                        elementType,
                        userId,
                    })
                    .catch((err) => logger.warn({ message: err.message }, "[ElementService] Background vision analysis error"));
            }

            crudOperationLog({ traceId, operation: "createElement:success", status: "ok", durationMs: Date.now() - start, elementId: element.id });

            return {
                element: {
                    ...element,
                    is_favorited: Boolean(element.is_favorited),
                    primary_media_id: primaryMedia?.id || element.primary_media_id || null,
                    primary_media_url: primaryMedia?.url || null,
                    reference_images_count: mediaRecords.length,
                    source_images_count: mediaRecords.length,
                },
                media: mediaRecords,
            };
        } catch (err) {
            crudOperationLog({ traceId, operation: "createElement:error", status: "error", durationMs: Date.now() - start, errorCode: err.statusCode || 500, message: err.message });
            throw err;
        }
    }

    // ── READ ───────────────────────────────────────────────────────────────────

    /**
     * List all elements for a project directly via `element.project_id` + batch `element_media`.
     */
    async listProjectElements(projectId, { userId = null } = {}) {
        const traceId = randomUUID();
        const start   = Date.now();

        try {
            if (userId) {
                await this.assertOwns("project", projectId, userId);
            }

            const elements = typeof this.db.elements.findByProject === "function"
                ? await this.db.elements.findByProject(projectId)
                : await this.db.elements.list({ projectId });

            const elementIds = (elements || []).map((el) => el.id).filter(Boolean);
            const linksByElement = new Map();

            if (elementIds.length > 0 && typeof this.db.elementMedia?.findByElementIds === "function") {
                try {
                    const allLinks = (await this.db.elementMedia.findByElementIds(elementIds)) || [];
                    for (const link of allLinks) {
                        const eid = link.element_id || link.elementId;
                        if (!eid) continue;
                        if (!linksByElement.has(eid)) linksByElement.set(eid, []);
                        linksByElement.get(eid).push(link);
                    }
                } catch {
                    // Non-fatal fallback
                }
            } else if (elementIds.length > 0 && typeof this.db.elementMedia?.findByElement === "function") {
                await Promise.all(
                    elementIds.map(async (eid) => {
                        const rows = await this.db.elementMedia.findByElement(eid).catch(() => []);
                        linksByElement.set(eid, rows || []);
                    })
                );
            }

            const enriched = await Promise.all(
                (elements || []).map(async (el) => {
                    const elLinks = linksByElement.get(el.id) || [];
                    const detailCount = elLinks.filter((l) => (l.role || l.mediaRole) === "detail" || !(l.role || l.mediaRole)).length;
                    const primaryLink = elLinks.find((l) => l.is_primary === true || l.isPrimary === true) || null;
                    const primaryMediaId = primaryLink?.media_id || primaryLink?.id || el.primary_media_id || null;
                    const primaryUrl = primaryLink
                        ? await this._resolveLinkMediaUrl(primaryLink)
                        : null;

                    return {
                        id:                      el.id,
                        name:                    el.name,
                        description:             el.description,
                        element_type:            el.element_type || "object",
                        guidelines:              el.guidelines || "",
                        project_id:              el.project_id || projectId,
                        user_id:                 el.user_id || null,
                        is_favorited:            Boolean(el.is_favorited),
                        primary_media_id:        primaryMediaId,
                        primary_media_url:       primaryUrl,
                        reference_images_count:  detailCount,
                        source_images_count:     detailCount, // compatibility alias
                        tags:                    el.tags || [],
                        workflow_id:             el.workflow_id || null,
                        created_at:              el.create_time,
                    };
                })
            );

            crudOperationLog({ traceId, operation: "listProjectElements", status: "ok", durationMs: Date.now() - start, count: enriched.length });
            return enriched;
        } catch (err) {
            crudOperationLog({ traceId, operation: "listProjectElements", status: "error", durationMs: Date.now() - start, message: err.message });
            throw err;
        }
    }

    /**
     * Retrieve full element details with reference image URLs and cover resolved from `element_media`.
     */
    async getElementById(id, { userId = null } = {}) {
        const traceId = randomUUID();

        try {
            if (userId) {
                await this.assertOwns("element", id, userId);
            }

            const element = await this.db.elements.resolveRecord(id);
            if (!element) return null;

            const rawLinks = typeof this.db.elementMedia?.findByElement === "function"
                ? (await this.db.elementMedia.findByElement(element.id).catch(() => []))
                : [];
            const hydratedLinks = await this._hydrateElementLinks(rawLinks);
            const referenceImages = hydratedLinks.map((m) => m.url).filter(Boolean);

            const primaryLink = hydratedLinks.find((m) => m.is_primary === true || m.isPrimary === true) || null;
            const primaryMediaId = primaryLink?.media_id || primaryLink?.id || null;
            const primaryUrl = primaryLink ? (primaryLink.url || await this._resolveLinkMediaUrl(primaryLink)) : null;

            crudOperationLog({ traceId, operation: "getElementById", status: "ok", elementId: element.id });

            return {
                ...element,
                is_favorited:            Boolean(element.is_favorited),
                primary_media_id:        primaryMediaId,
                primary_media_url:       primaryUrl,
                reference_images:        referenceImages,
                reference_images_count:  referenceImages.length,
                source_images_count:     referenceImages.length, // compatibility alias
                media:                   hydratedLinks,
            };
        } catch (err) {
            crudOperationLog({ traceId, operation: "getElementById", status: "error", message: err.message });
            throw err;
        }
    }

    /**
     * Toggle or explicitly set favorite state on `public.element.is_favorited`.
     */
    async toggleLike({ elementId, favorited = undefined, userId = null } = {}) {
        const traceId = randomUUID();
        if (!elementId) {
            throw new CrudServiceError("elementId is required", {
                statusCode: 400, errorCode: "VALIDATION_ERROR", traceId, operation: "toggleLike",
            });
        }

        if (userId) {
            await this.assertOwns("element", elementId, userId);
        }

        const existing = await this.db.elements.resolveRecord(elementId);
        if (!existing) {
            throw new CrudServiceError(`Element not found: ${elementId}`, {
                statusCode: 404, errorCode: "NOT_FOUND", traceId, operation: "toggleLike",
            });
        }

        const nextFavorited = favorited !== undefined ? Boolean(favorited) : !Boolean(existing.is_favorited);
        const updated = (await this.db.elements.update(existing.id, { is_favorited: nextFavorited })) || existing;

        return {
            ...existing,
            ...updated,
            is_favorited: nextFavorited,
        };
    }

    /**
     * Explicitly set or switch the element's cover media via atomic primary RPC (`set_element_primary_media`).
     */
    async setElementCover({ elementId, mediaId, userId }) {
        if (mediaId === undefined || mediaId === "") {
            throw new CrudServiceError("mediaId is required", { statusCode: 400, errorCode: "VALIDATION_ERROR" });
        }
        return this.updateElement(elementId, { primaryMediaId: mediaId }, userId);
    }

    /**
     * Standalone primary media setter for elements (`PATCH /api/v2/elements/:id/primary-media`).
     */
    async setPrimaryMedia({ elementId, mediaId, userId }) {
        return this.setElementCover({ elementId, mediaId, userId });
    }

    /**
     * Resolve element by name or UUID and return generation context for prompt-building.
     */
    async getElementContextForPrompt({ nameOrId, projectId }) {
        try {
            const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            let element = UUID_RE.test(nameOrId)
                ? await this.db.elements.findById(nameOrId)
                : null;

            if (!element) {
                element = await this.db.elements.findByName(nameOrId, projectId);
            }
            if (!element) return null;

            const rawLinks = typeof this.db.elementMedia?.findByElement === "function"
                ? (await this.db.elementMedia.findByElement(element.id).catch(() => []))
                : [];
            const hydratedLinks = await this._hydrateElementLinks(rawLinks);

            return {
                name:               element.name,
                description:        element.description || null,
                referenceImageUrls: hydratedLinks.map((m) => m.url).filter(Boolean),
                contextNote:        element.description
                    ? `Element Context (${element.name}): ${element.description}`
                    : null,
            };
        } catch (err) {
            logger.error({ nameOrId, projectId, message: err.message }, "[ElementService] getElementContextForPrompt error");
            return null;
        }
    }

    // ── UPDATE ─────────────────────────────────────────────────────────────────

    /**
     * Partial update — only explicitly provided fields are updated.
     * Allowed entity fields: name, description, guidelines, tags, element_type, is_favorited.
     * Cover lifecycle: optional primaryMediaId / coverMediaId (preserves current Cover when omitted;
     * clears Cover when null; updates Cover atomically via `element_media` when provided).
     */
    async updateElement(id, patchData = {}, userId = null) {
        const traceId = randomUUID();
        const start   = Date.now();

        if (userId) {
            await this.assertOwns("element", id, userId);
        }

        const existing = await this.db.elements.resolveRecord(id);
        if (!existing) {
            throw new CrudServiceError(`Element not found: ${id}`, {
                statusCode: 404, errorCode: "NOT_FOUND", traceId, operation: "updateElement",
            });
        }

        const elementId = existing.id;

        // 1. Cover / Primary media lifecycle via `element_media`
        const requestedPrimaryMediaId =
            patchData.primaryMediaId !== undefined
                ? patchData.primaryMediaId
                : patchData.primary_media_id !== undefined
                    ? patchData.primary_media_id
                    : patchData.coverMediaId;

        let primaryMediaIdResult = undefined;

        if (requestedPrimaryMediaId !== undefined) {
            if (requestedPrimaryMediaId === null) {
                if (this.mediaService?.clearElementCover) {
                    await this.mediaService.clearElementCover({ elementId });
                } else if (this.db.elementMedia?.clearPrimaryMedia) {
                    await this.db.elementMedia.clearPrimaryMedia(elementId);
                }
                primaryMediaIdResult = null;
            } else {
                const targetMediaId = String(requestedPrimaryMediaId).trim();
                const elemMedia = (await this.db.elementMedia?.findByElement?.(elementId)) || [];

                const isLinked = elemMedia.some((m) => (m.media_id || m.id) === targetMediaId);
                if (!isLinked) {
                    throw new CrudServiceError(`Media ${targetMediaId} does not belong to element ${elementId}`, {
                        statusCode: 400,
                        errorCode: "INVALID_MEDIA",
                        traceId,
                        operation: "updateElement",
                    });
                }

                if (this.mediaService?.setElementCover) {
                    await this.mediaService.setElementCover({ elementId, mediaId: targetMediaId });
                } else if (this.db.elementMedia?.setPrimaryMedia) {
                    await this.db.elementMedia.setPrimaryMedia(elementId, targetMediaId);
                }
                primaryMediaIdResult = targetMediaId;
            }
        }

        // 2. Partial entity fields update
        const allowedPatch = {};

        if (patchData.name !== undefined) {
            allowedPatch.name = String(patchData.name).replace(/^@+/, "").trim();
        }
        if (patchData.description !== undefined) {
            allowedPatch.description = patchData.description == null
                ? null
                : String(patchData.description).trim() || null;
        }
        if (patchData.guidelines !== undefined) {
            allowedPatch.guidelines = patchData.guidelines == null
                ? ""
                : (Array.isArray(patchData.guidelines)
                    ? patchData.guidelines.map((g) => String(g).trim()).filter(Boolean).join("\n")
                    : String(patchData.guidelines).trim());
        }
        if (patchData.tags !== undefined) {
            allowedPatch.tags = Array.isArray(patchData.tags) ? patchData.tags : [];
        }
        if (patchData.is_favorited !== undefined) {
            allowedPatch.is_favorited = Boolean(patchData.is_favorited);
        } else if (patchData.favorited !== undefined) {
            allowedPatch.is_favorited = Boolean(patchData.favorited);
        }
        if (primaryMediaIdResult !== undefined) {
            allowedPatch.primary_media_id = primaryMediaIdResult;
        }

        const resolvedType = patchData.element_type ?? patchData.type ?? patchData.elementType;
        if (resolvedType !== undefined) {
            allowedPatch.element_type = String(resolvedType).toLowerCase().trim();
        }

        let updated = existing;
        if (Object.keys(allowedPatch).length > 0) {
            updated = (await this.db.elements.update(elementId, allowedPatch)) || existing;
        }

        // 3. Resolve primary_media_url dynamically from canonical `element_media`
        const primaryLink = typeof this.db.elementMedia?.getPrimaryMedia === "function"
            ? await this.db.elementMedia.getPrimaryMedia(elementId).catch(() => null)
            : null;
        const primaryMediaUrl = primaryLink ? await this._resolveLinkMediaUrl(primaryLink) : null;
        const resolvedPrimaryId =
            primaryMediaIdResult !== undefined
                ? primaryMediaIdResult
                : (primaryLink?.media_id || primaryLink?.id || updated.primary_media_id || null);

        crudOperationLog({ traceId, operation: "updateElement", status: "ok", durationMs: Date.now() - start, id: elementId });

        return {
            ...existing,
            ...updated,
            is_favorited: Boolean(updated.is_favorited ?? existing.is_favorited),
            primary_media_id: resolvedPrimaryId,
            primaryMediaId: resolvedPrimaryId,
            primary_media_url: primaryMediaUrl,
        };
    }

    // ── DELETE ─────────────────────────────────────────────────────────────────

    /**
     * Directly delete a standalone element and unlink all `element_media` rows via
     * 3-table safe `unlink_element_media_and_reap_orphan`, cleaning cloud storage ONLY
     * when `reapResult.is_orphan === true && reapResult.storage_url`.
     */
    async deleteElement(id, userId = null) {
        const traceId = randomUUID();
        const start   = Date.now();

        try {
            if (!id) {
                throw new CrudServiceError("elementId is required", {
                    statusCode: 400, errorCode: "VALIDATION_ERROR", traceId, operation: "deleteElement",
                });
            }

            if (userId) {
                await this.assertOwns("element", id, userId);
            }

            const element = await this.db.elements.resolveRecord(id);
            if (!element) {
                throw new CrudServiceError(`Element not found: ${id}`, {
                    statusCode: 404, errorCode: "NOT_FOUND", traceId, operation: "deleteElement",
                });
            }

            const elementId = element.id;
            const links = typeof this.db.elementMedia?.findByElement === "function"
                ? (await this.db.elementMedia.findByElement(elementId)) || []
                : [];

            const uniqueMediaIds = [...new Set(links.map((l) => l.media_id || l.id).filter(Boolean))];
            let unlinkedMediaCount = 0;
            let deletedOrphanCount = 0;
            const storageFailures = [];

            for (const mediaId of uniqueMediaIds) {
                const reapResult = await this.db.elementMedia.unlinkAndReapOrphan(elementId, mediaId, null);
                if (reapResult?.unlinked === true) {
                    unlinkedMediaCount += 1;
                }
                if (reapResult?.unlinked === true && reapResult.is_orphan === true) {
                    deletedOrphanCount += 1;
                    if (reapResult.storage_url && this.storageService?.deleteByUrl) {
                        try {
                            await this.storageService.deleteByUrl(reapResult.storage_url);
                        } catch (storageErr) {
                            storageFailures.push({
                                mediaId,
                                url: reapResult.storage_url,
                                message: storageErr?.message || String(storageErr),
                            });
                            crudOperationLog({
                                traceId,
                                operation: "deleteElement:storageDelete",
                                status: "warning",
                                elementId,
                                mediaId,
                                message: storageErr?.message,
                            });
                        }
                    }
                }
            }

            await this.db.elements.deleteById(elementId);

            crudOperationLog({
                traceId,
                operation: "deleteElement",
                status: "ok",
                durationMs: Date.now() - start,
                id: elementId,
                unlinkedMediaCount,
                deletedOrphanCount,
            });

            return {
                elementId,
                workflowId: element.workflow_id || elementId,
                unlinkedMediaCount,
                deletedOrphanCount,
                deletedMediaCount: deletedOrphanCount,
                storageFailures,
            };
        } catch (err) {
            crudOperationLog({ traceId, operation: "deleteElement", status: "error", durationMs: Date.now() - start, message: err.message });
            throw err;
        }
    }

    // ── AI ANALYSIS ────────────────────────────────────────────────────────────

    /**
     * Trigger Vision AI analysis for a standalone element (accepts `elementId` or legacy `workflowId`).
     */
    async analyzeElement({ projectId, elementId, workflowId, imageUrls, elementName, elementType, userId = null }) {
        const targetElementId = elementId || workflowId || null;
        if (userId && projectId) {
            await this.assertOwns("project", projectId, userId);
        }
        if (userId && targetElementId) {
            await this.assertOwns("element", targetElementId, userId);
        }
        return this.analysisService.analyzeElement({
            projectId,
            elementId: targetElementId,
            workflowId,
            imageUrls,
            elementName: elementName || "Element",
            elementType: elementType || "object",
            userId,
        });
    }

    /**
     * Add a single reference image to an existing element.
     */
    async addImageToElement({ elementId, imageUrl, file, mediaId, projectId, userId }) {
        return this.mediaService.addReferenceMedia({ elementId, imageUrl, file, mediaId, projectId, userId });
    }

    // ── PROMPT BUILDING ────────────────────────────────────────────────────────

    /**
     * Resolve @ElementName tokens and build generation prompt payload.
     */
    async buildPromptPayload({ userPrompt, elements = [], elementIds = [], projectId }) {
        const resolvedElements = [...elements];

        for (const id of elementIds) {
            const elem = await this.db.elements.findById(id);
            if (elem) resolvedElements.push(elem);
        }

        // Resolve @ElementName tokens from DB using this instance's getElementContextForPrompt
        if (projectId && typeof userPrompt === "string") {
            const tokens = extractElementTokens(userPrompt);
            for (const token of tokens) {
                try {
                    const ctx = await this.getElementContextForPrompt({ nameOrId: token, projectId });
                    if (ctx) {
                        resolvedElements.push({
                            name:             ctx.name,
                            description:      ctx.description,
                            reference_images: ctx.referenceImageUrls,
                            _contextNote:     ctx.contextNote,
                        });
                    } else {
                        logger.warn({ token, projectId }, `[ElementService] @${token} not found in project ${projectId} — skipping`);
                    }
                } catch (err) {
                    logger.warn({ token, projectId, error: err.message }, `[ElementService] Failed to resolve @${token}`);
                }
            }
        }

        return promptBuilderProService.buildMultiElementPayload({ userPrompt, elements: resolvedElements });
    }
}

// ─── Default singleton instance ────────────────────────────────────────────────

const defaultElementMediaService = new ElementMediaService({
    db: { elements: elementRepository, elementMedia: elementMediaRepository, media: defaultMediaRepo },
    storageService:     null,
    mediaUploadService: { upload: async () => ({ files: [], uploaded: [] }), discard: async () => ({}) },
});

const defaultInstance = new ElementService({
    db: { elements: elementRepository, elementMedia: elementMediaRepository, media: defaultMediaRepo },
    mediaService:    defaultElementMediaService,
    analysisService: new ElementAnalysisService(),
});

// ─── Named function exports (for controller imports) ──────────────────────────

export const createElement             = (params)                => defaultInstance.createElement(params);
export const listProjectElements       = (projectId, options)    => defaultInstance.listProjectElements(projectId, options);
export const getElementById            = (id, options)           => defaultInstance.getElementById(id, options);
export const updateElement             = (id, patchData, userId) => defaultInstance.updateElement(id, patchData, userId);
export const deleteElement             = (id, userId)            => defaultInstance.deleteElement(id, userId);
export const analyzeElement            = (params)                => defaultInstance.analyzeElement(params);
export const getElementContextForPrompt = (params)               => defaultInstance.getElementContextForPrompt(params);
export const addImageToElement         = (params)                => defaultInstance.addImageToElement(params);
export const setElementCover           = (params)                => defaultInstance.setElementCover(params);
export const setPrimaryMedia           = (params)                => defaultInstance.setPrimaryMedia(params);
export const toggleLike                = (params)                => defaultInstance.toggleLike(params);

export default defaultInstance;
