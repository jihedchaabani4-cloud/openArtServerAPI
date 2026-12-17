/**
 * @owns System 7: Elements
 * ElementService
 * Application / Domain Service for standalone AI Elements (decoupled from `public.workflow`).
 *
 * Clean Architecture Boundary:
 *   - Orchestrates standalone Element lifecycle: create, read, update, favorite toggle, cover switch, delete, prompt-building.
 *   - Coordinates with ElementMediaService & ElementMediaRepository (`public.element_media`).
 *   - `element_media.is_cover` is the single source of truth for Element Cover.
 *   - Reference images are dynamically derived from `element_media`.
 *   - Zero reads/writes to `public.workflow` or `public.workflow_media`.
 */

import { randomUUID } from "node:crypto";
import {
    crudOperationLog,
    CrudServiceError,
    ValidationError as SharedValidationError,
    createLogger,
    parsePaginationParams,
} from "#shared";
import { assertOwns } from "#identity/tools";
import { elementRepository } from "../db/ElementRepository.js";
import { elementMediaRepository } from "../db/ElementMediaRepository.js";
import { MediaRepository, hasInFlightMedia } from "../../media/tools.js";
import { MediaConflictError } from "../../errors.js";
import { ElementMediaService, getElementMaxMedia } from "./ElementMediaService.js";
import { ElementAnalysisService } from "./ElementAnalysisService.js";
import promptBuilderProService, { extractElementTokens } from "./promptBuilderProService.js";
import {
    resolveElementCoverMedia,
    toV1ElementDto,
    toV1ElementMediaItem,
} from "./elementMediaDto.js";
import { ElementsError } from "../errors.js";

export { toV1ElementDto, toV1ElementMediaItem };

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
     * @param {Function} [deps.resolveProjectId] - IoC callback resolving default/explicit project_id (zero #workspace/tools import per R14)
     */
    constructor({
        db,
        mediaService = null,
        elementMediaService = null,
        analysisService = null,
        storageService = null,
        assertOwns: assertOwnsFn = assertOwns,
        resolveProjectId = null,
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
        this.mediaService     = resolvedMediaService;
        this.storageService   = storageService || resolvedMediaService.storageService || null;
        this.analysisService  = analysisService || new ElementAnalysisService({
            elementRepo: this.db.elements,
            elementMediaRepo: this.db.elementMedia,
            mediaRepo: this.db.media,
        });
        this.assertOwns       = assertOwnsFn || assertOwns;
        this.resolveProjectId = typeof resolveProjectId === "function" ? resolveProjectId : null;
    }

    /**
     * IoC setter for default project resolution callback wired at container composition root.
     *
     * @param {Function|null} fn
     */
    setResolveProjectId(fn) {
        this.resolveProjectId = typeof fn === "function" ? fn : null;
    }

    async _resolveProjectIdForWrite({ projectId, userId, operation }) {
        const trimmed = typeof projectId === "string" ? projectId.trim() : "";
        if (!trimmed || trimmed === "default") {
            if (!this.resolveProjectId) {
                throw new CrudServiceError("project_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    operation,
                });
            }
            const resolved = await this.resolveProjectId({
                userId,
                projectId: trimmed || undefined,
            });
            const resolvedId = typeof resolved === "string" ? resolved : resolved?.id;
            if (!resolvedId) {
                throw new ElementsError(
                    "ELEMENTS_PROJECT_RESOLUTION_FAILED",
                    "Failed to resolve default project",
                    { statusCode: 500, category: "SERVER_FAULT" }
                );
            }
            return resolvedId;
        }

        await this.assertOwns("project", trimmed, userId);
        return trimmed;
    }

    async _resolveProjectIdForList({ projectId, userId }) {
        const trimmed = typeof projectId === "string" ? projectId.trim() : "";
        if (!trimmed) return null;

        if (trimmed === "default") {
            if (!this.resolveProjectId) {
                throw new ElementsError(
                    "ELEMENTS_CONFIGURATION_ERROR",
                    "resolveProjectId is not configured on ElementService",
                    { statusCode: 500, category: "SERVER_FAULT" }
                );
            }
            const resolved = await this.resolveProjectId({ userId, projectId: "default" });
            const resolvedId = typeof resolved === "string" ? resolved : resolved?.id;
            if (!resolvedId) {
                throw new ElementsError(
                    "ELEMENTS_PROJECT_RESOLUTION_FAILED",
                    "Failed to resolve default project",
                    { statusCode: 500, category: "SERVER_FAULT" }
                );
            }
            return resolvedId;
        }

        await this.assertOwns("project", trimmed, userId);
        return trimmed;
    }

    async _hydrateBatchElementLinks(elements = []) {
        const linksByElement = new Map();
        if (!Array.isArray(elements) || elements.length === 0) return linksByElement;

        const elementIds = elements.map((el) => el.id).filter(Boolean);
        let allLinks = [];

        if (elementIds.length > 0 && typeof this.db.elementMedia?.findByElementIds === "function") {
            allLinks = (await this.db.elementMedia.findByElementIds(elementIds).catch(() => [])) || [];
        } else if (elementIds.length > 0 && typeof this.db.elementMedia?.findByElement === "function") {
            const perElement = await Promise.all(
                elementIds.map(async (eid) => {
                    const rows = (await this.db.elementMedia.findByElement(eid).catch(() => [])) || [];
                    return rows.map((row) =>
                        row.element_id || row.elementId ? row : { ...row, element_id: eid }
                    );
                })
            );
            allLinks = perElement.flat();
        }

        const hydratedLinks = await this._hydrateElementLinks(allLinks);
        for (const link of hydratedLinks) {
            const eid = link?.element_id || link?.elementId;
            if (!eid) continue;
            if (!linksByElement.has(eid)) linksByElement.set(eid, []);
            linksByElement.get(eid).push(link);
        }

        return linksByElement;
    }

    async _assertNoInFlightElementMedia(elementId, links = []) {
        const list = Array.isArray(links) ? links.filter(Boolean) : [];
        if (list.length === 0) return;

        const mediaToCheck = [...list];
        const idsMissingStatus = list
            .filter((l) => l.status === undefined && (l.media_id || l.mediaId || l.id))
            .map((l) => l.media_id || l.mediaId || l.id);

        if (idsMissingStatus.length > 0 && this.db?.media) {
            if (typeof this.db.media.findByIds === "function") {
                const fetched = (await this.db.media.findByIds(idsMissingStatus).catch(() => [])) || [];
                if (Array.isArray(fetched)) mediaToCheck.push(...fetched);
            } else if (typeof this.db.media.findById === "function") {
                for (const mId of idsMissingStatus) {
                    const rec = await this.db.media.findById(mId).catch(() => null);
                    if (rec) mediaToCheck.push(rec);
                }
            }
        }

        if (hasInFlightMedia(mediaToCheck)) {
            throw new MediaConflictError(
                "Cannot delete element while linked media is still processing",
                {
                    code: "media_processing",
                    errorCode: "MEDIA_PROCESSING",
                    statusCode: 409,
                    context: { elementId },
                }
            );
        }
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
    async createElement({ name, description, projectId, project_id, tags = [], userId, element_type, type, images, imageUrls, sourceImages, autoAnalyze = false }) {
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

            // 1. Persist standalone element record directly (no workflow_id column)
            const element = await this.db.elements.create({
                user_id:      userId,
                project_id:   pId,
                name:         name.trim(),
                element_type: elementType,
                description:  description?.trim() || null,
                is_favorited: false,
                tags,
            });

            // 2. Attach initial images if provided
            const mediaRecords = [];
            let coverMedia = null;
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
                        if (added.media.is_cover === true || added.media.isCover === true || (!coverMedia && i === 0)) {
                            coverMedia = added.media;
                        }
                        if (added.url || added.media.url) storageUrls.push(added.url || added.media.url);
                    }
                }
            }

            // 3. Background vision analysis is STRICTLY opt-in (`autoAnalyze === true`)
            if (autoAnalyze === true && this.analysisService && storageUrls.length > 0) {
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

            const coverMediaId = coverMedia?.id || null;
            const coverMediaUrl = coverMedia?.url || null;

            return {
                element: {
                    ...element,
                    is_favorited: Boolean(element.is_favorited),
                    cover_media_id: coverMediaId,
                    coverMediaId,
                    cover_media_url: coverMediaUrl,
                    coverMediaUrl,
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
                    const mediaCount = elLinks.length;
                    const { coverMedia: coverLink, coverMediaId } = resolveElementCoverMedia(elLinks);
                    const coverUrl = coverLink
                        ? await this._resolveLinkMediaUrl(coverLink)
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
                        cover_media_id:          coverMediaId,
                        coverMediaId,
                        cover_media_url:         coverUrl,
                        coverMediaUrl:           coverUrl,
                        reference_images_count:  mediaCount,
                        source_images_count:     mediaCount,
                        tags:                    el.tags || [],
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

            const { coverMedia: coverLink, coverMediaId } = resolveElementCoverMedia(hydratedLinks);
            const coverUrl = coverLink ? (coverLink.url || await this._resolveLinkMediaUrl(coverLink)) : null;

            crudOperationLog({ traceId, operation: "getElementById", status: "ok", elementId: element.id });

            return {
                ...element,
                is_favorited:            Boolean(element.is_favorited),
                cover_media_id:          coverMediaId,
                coverMediaId,
                cover_media_url:         coverUrl,
                coverMediaUrl:           coverUrl,
                reference_images:        referenceImages,
                reference_images_count:  referenceImages.length,
                source_images_count:     referenceImages.length,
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
     * Explicitly set or switch the element's cover media via atomic cover RPC (`set_element_cover_media`).
     */
    async setElementCover({ elementId, mediaId, userId }) {
        if (mediaId === undefined || mediaId === "") {
            throw new CrudServiceError("mediaId is required", { statusCode: 400, errorCode: "VALIDATION_ERROR" });
        }
        return this.updateElement(elementId, { coverMediaId: mediaId }, userId);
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
     * Cover lifecycle: optional coverMediaId / cover_media_id (preserves current Cover when omitted;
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

        // 1. Cover media lifecycle via `element_media`
        const requestedCoverMediaId =
            patchData.coverMediaId !== undefined
                ? patchData.coverMediaId
                : patchData.cover_media_id;

        let coverMediaIdResult = undefined;

        if (requestedCoverMediaId !== undefined) {
            if (requestedCoverMediaId === null) {
                if (this.mediaService?.clearElementCover) {
                    await this.mediaService.clearElementCover({ elementId });
                } else if (this.db.elementMedia?.clearCoverMedia) {
                    await this.db.elementMedia.clearCoverMedia(elementId);
                }
                coverMediaIdResult = null;
            } else {
                const targetMediaId = String(requestedCoverMediaId).trim();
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
                } else if (this.db.elementMedia?.setCoverMedia) {
                    await this.db.elementMedia.setCoverMedia(elementId, targetMediaId);
                }
                coverMediaIdResult = targetMediaId;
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

        const resolvedType = patchData.element_type ?? patchData.type ?? patchData.elementType;
        if (resolvedType !== undefined) {
            allowedPatch.element_type = String(resolvedType).toLowerCase().trim();
        }

        let updated = existing;
        if (Object.keys(allowedPatch).length > 0) {
            updated = (await this.db.elements.update(elementId, allowedPatch)) || existing;
        }

        // 3. Resolve cover_media_url dynamically from canonical `element_media`
        const coverLink = typeof this.db.elementMedia?.getCoverMedia === "function"
            ? await this.db.elementMedia.getCoverMedia(elementId).catch(() => null)
            : null;
        const coverMediaUrl = coverLink ? await this._resolveLinkMediaUrl(coverLink) : null;
        const resolvedCoverId =
            coverMediaIdResult !== undefined
                ? coverMediaIdResult
                : (coverLink?.media_id || coverLink?.id || null);

        crudOperationLog({ traceId, operation: "updateElement", status: "ok", durationMs: Date.now() - start, id: elementId });

        return {
            ...existing,
            ...updated,
            is_favorited: Boolean(updated.is_favorited ?? existing.is_favorited),
            cover_media_id: resolvedCoverId,
            coverMediaId: resolvedCoverId,
            cover_media_url: coverMediaUrl,
            coverMediaUrl,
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

            // Guard against hard-deleting an element while any linked media is in-flight (409 media_processing)
            await this._assertNoInFlightElementMedia(elementId, links);

            const uniqueMediaIds = [...new Set(links.map((l) => l.media_id || l.id).filter(Boolean))];
            let unlinkedMediaCount = 0;
            let deletedOrphanCount = 0;
            const storageFailures = [];

            for (const mediaId of uniqueMediaIds) {
                const reapResult = await this.db.elementMedia.unlinkAndReapOrphan(elementId, mediaId);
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
                workflowId: elementId,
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

    // ── /v1 Headless API Methods ───────────────────────────────────────────────

    /**
     * Keyset-paginated element listing for `GET /v1/elements`.
     * - `projectId === "default"` -> resolves via injected `resolveProjectId`
     * - explicit `projectId` -> verified via `assertOwns("project", projectId, userId)`
     * - omitted `projectId` -> user-wide listing
     */
    async listElements({
        userId,
        projectId = null,
        elementType = null,
        favorited = undefined,
        limit = 20,
        cursor = null,
    } = {}) {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "listElements",
            });
        }

        const { limit: safeLimit, decodedCursor } = parsePaginationParams(
            { limit, cursor },
            { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
        );

        const resolvedProjectId = await this._resolveProjectIdForList({ projectId, userId });

        const { items, hasMore, nextCursor } = await this.db.elements.listPaginated({
            userId,
            projectId: resolvedProjectId,
            elementType,
            favorited,
            limit: safeLimit,
            decodedCursor,
        });

        const linksByElement = await this._hydrateBatchElementLinks(items);
        const maxMedia = getElementMaxMedia();
        const data = items.map((elem) =>
            toV1ElementDto(elem, linksByElement.get(elem.id) || [], { maxMedia })
        );

        return {
            data,
            meta: {
                limit: safeLimit,
                has_more: Boolean(hasMore),
                next_cursor: nextCursor ?? null,
            },
        };
    }

    async _loadHydratedElementV1(elementId, fallbackRecord = null) {
        const element = (await this.db.elements.resolveRecord(elementId).catch(() => null)) || fallbackRecord;
        if (!element) {
            throw new CrudServiceError(`Element not found: ${elementId}`, {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                operation: "getElementV1",
            });
        }

        const rawLinks =
            typeof this.db.elementMedia?.findByElement === "function"
                ? (await this.db.elementMedia.findByElement(element.id).catch(() => [])) || []
                : [];
        const hydratedLinks = await this._hydrateElementLinks(rawLinks);
        return toV1ElementDto(element, hydratedLinks, { maxMedia: getElementMaxMedia() });
    }

    /**
     * Retrieves a single hydrated v1 Element DTO (`404` if missing or foreign).
     */
    async getElementV1({ elementId, userId } = {}) {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "getElementV1",
            });
        }
        if (!elementId) {
            throw new CrudServiceError("elementId is required", {
                statusCode: 400,
                errorCode: "VALIDATION_ERROR",
                operation: "getElementV1",
            });
        }

        await this.assertOwns("element", elementId, userId);
        return this._loadHydratedElementV1(elementId);
    }

    /**
     * Creates a standalone Element for `POST /v1/elements`.
     * - Resolves optional `projectId` via injected `resolveProjectId`.
     * - Enforces `mediaIds.length <= maxMedia (6)`.
     * - Background Vision AI analysis is STRICTLY opt-in (`autoAnalyze === true`, default `false`).
     */
    async createElementV1({
        userId,
        name,
        projectId = null,
        description = null,
        elementType = "object",
        guidelines = "",
        favorited = false,
        mediaIds = [],
        autoAnalyze = false,
    } = {}) {
        const traceId = randomUUID();
        const start = Date.now();
        crudOperationLog({ traceId, operation: "createElementV1:start", name, projectId, elementType });

        try {
            if (!userId || userId === "anonymous") {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "createElementV1",
                });
            }

            const cleanName = typeof name === "string" ? name.trim() : "";
            if (!cleanName) {
                const err = new SharedValidationError("invalid_parameter", "name is required.", {
                    statusCode: 400,
                    context: { param: "name" },
                });
                err.param = "name";
                throw err;
            }

            const normalizedMediaIds = Array.isArray(mediaIds)
                ? [...new Set(mediaIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))]
                : [];
            const maxMedia = getElementMaxMedia();

            if (normalizedMediaIds.length > maxMedia) {
                throw new CrudServiceError(`Maximum ${maxMedia} reference images allowed per element`, {
                    statusCode: 400,
                    errorCode: "LIMIT_EXCEEDED",
                    traceId,
                    operation: "createElementV1",
                    details: { max: maxMedia, current: normalizedMediaIds.length },
                });
            }

            const targetProjectId = await this._resolveProjectIdForWrite({
                projectId,
                userId,
                operation: "createElementV1",
            });

            // Fail-closed ownership verification across all supplied media_ids BEFORE creating element row
            for (const mediaId of normalizedMediaIds) {
                await this.assertOwns("media", mediaId, userId);
            }

            const normalizedType =
                typeof elementType === "string" && elementType.trim()
                    ? elementType.trim().toLowerCase()
                    : "object";
            const normalizedGuidelines = Array.isArray(guidelines)
                ? guidelines.map((g) => String(g).trim()).filter(Boolean).join("\n")
                : guidelines === null || guidelines === undefined
                    ? ""
                    : String(guidelines).trim();
            const normalizedDesc =
                description === null || description === undefined
                    ? null
                    : String(description).trim() || null;

            const element = await this.db.elements.create({
                user_id: userId,
                project_id: targetProjectId,
                name: cleanName,
                element_type: normalizedType,
                description: normalizedDesc,
                guidelines: normalizedGuidelines,
                is_favorited: Boolean(favorited),
            });

            const attachedMedia = [];
            const storageUrls = [];

            if (normalizedMediaIds.length > 0 && this.mediaService?.addReferenceMedia) {
                try {
                    for (const mediaId of normalizedMediaIds) {
                        const added = await this.mediaService.addReferenceMedia({
                            elementId: element.id,
                            mediaId,
                            projectId: null,
                            userId,
                        });
                        if (added?.media) {
                            attachedMedia.push(added.media);
                            if (added.url || added.media.url) {
                                storageUrls.push(added.url || added.media.url);
                            }
                        }
                    }
                } catch (attachErr) {
                    if (typeof this.db.elementMedia?.unlinkAndReapOrphan === "function") {
                        for (const item of attachedMedia) {
                            const mId = item.media_id || item.id;
                            if (mId) {
                                await this.db.elementMedia.unlinkAndReapOrphan(element.id, mId).catch(() => {});
                            }
                        }
                    }
                    if (typeof this.db.elements?.deleteById === "function") {
                        await this.db.elements.deleteById(element.id).catch(() => {});
                    }
                    throw attachErr;
                }
            }

            // Background Vision AI analysis is STRICTLY opt-in (`autoAnalyze === true`)
            if (autoAnalyze === true && this.analysisService && storageUrls.length > 0) {
                this.analysisService
                    .analyzeElement({
                        projectId: targetProjectId,
                        elementId: element.id,
                        imageUrls: storageUrls,
                        elementName: cleanName,
                        elementType: normalizedType,
                        userId,
                    })
                    .catch((err) =>
                        logger.warn({ message: err.message }, "[ElementService] Opt-in background vision analysis error")
                    );
            }

            crudOperationLog({
                traceId,
                operation: "createElementV1:success",
                status: "ok",
                durationMs: Date.now() - start,
                elementId: element.id,
            });

            return toV1ElementDto(element, attachedMedia, { maxMedia });
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "createElementV1:error",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Consolidated `PATCH /v1/elements/:id` supporting metadata update, favorite toggle,
     * AND atomic cover switch (`coverMediaId: uuid`) or clear (`coverMediaId: null`) in one call.
     */
    async updateElementV1({
        elementId,
        userId,
        name = undefined,
        description = undefined,
        elementType = undefined,
        guidelines = undefined,
        favorited = undefined,
        coverMediaId = undefined,
    } = {}) {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "updateElementV1",
            });
        }

        const patchData = {};
        if (name !== undefined) patchData.name = name;
        if (description !== undefined) patchData.description = description;
        if (elementType !== undefined) patchData.element_type = elementType;
        if (guidelines !== undefined) patchData.guidelines = guidelines;
        if (favorited !== undefined) patchData.favorited = Boolean(favorited);
        if (coverMediaId !== undefined) patchData.coverMediaId = coverMediaId;

        const updated = await this.updateElement(elementId, patchData, userId);
        const rawLinks =
            typeof this.db.elementMedia?.findByElement === "function"
                ? (await this.db.elementMedia.findByElement(updated.id || elementId).catch(() => [])) || []
                : [];
        const hydratedLinks = await this._hydrateElementLinks(rawLinks);
        return toV1ElementDto(updated, hydratedLinks, { maxMedia: getElementMaxMedia() });
    }

    /**
     * Deletes an element after enforcing the `409 media_processing` in-flight guard
     * and returns the canonical v1 delete receipt.
     */
    async deleteElementV1({ elementId, userId } = {}) {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "deleteElementV1",
            });
        }

        const res = await this.deleteElement(elementId, userId);
        return {
            id: res.elementId,
            deleted: true,
            unlinked_media_count: res.unlinkedMediaCount,
            reaped_media_count: res.deletedOrphanCount,
        };
    }

    /**
     * Explicit Vision AI analysis of attached element media for `POST /v1/elements/:id/analyze`.
     * Updates `description` and returns `{ element_id, description, keywords, element }`.
     */
    async analyzeElementV1({ elementId, userId, elementType = undefined } = {}) {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "analyzeElementV1",
            });
        }
        if (!elementId) {
            throw new CrudServiceError("elementId is required", {
                statusCode: 400,
                errorCode: "VALIDATION_ERROR",
                operation: "analyzeElementV1",
            });
        }

        await this.assertOwns("element", elementId, userId);

        const existing = await this.db.elements.resolveRecord(elementId);
        if (!existing) {
            throw new CrudServiceError(`Element not found: ${elementId}`, {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                operation: "analyzeElementV1",
            });
        }

        const resolvedElementId = existing.id;
        const resolvedType =
            typeof elementType === "string" && elementType.trim()
                ? elementType.trim().toLowerCase()
                : existing.element_type || "object";

        const analysisResult = await this.analysisService.analyzeElement({
            projectId: existing.project_id,
            elementId: resolvedElementId,
            elementName: existing.name || "Element",
            elementType: resolvedType,
            userId,
        });

        const reloaded = (await this.db.elements.resolveRecord(resolvedElementId).catch(() => null)) || existing;
        const effectiveElement = {
            ...reloaded,
            description: reloaded.description ?? analysisResult.description ?? null,
        };
        if (analysisResult.description !== undefined && reloaded.description !== analysisResult.description) {
            effectiveElement.description = analysisResult.description;
        }

        const rawLinks =
            typeof this.db.elementMedia?.findByElement === "function"
                ? (await this.db.elementMedia.findByElement(resolvedElementId).catch(() => [])) || []
                : [];
        const hydratedLinks = await this._hydrateElementLinks(rawLinks);
        const elementDto = toV1ElementDto(effectiveElement, hydratedLinks, { maxMedia: getElementMaxMedia() });

        return {
            element_id: resolvedElementId,
            description: analysisResult.description ?? elementDto.description ?? null,
            keywords: Array.isArray(analysisResult.keywords) ? analysisResult.keywords : [],
            element: elementDto,
        };
    }

    async addMediaV1({ elementId, userId, mediaId = null, source = null } = {}) {
        return this.mediaService.addMedia({ elementId, userId, mediaId, source });
    }

    async removeMediaV1({ elementId, mediaId, userId } = {}) {
        return this.mediaService.removeMedia({ elementId, mediaId, userId });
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
export const toggleLike                = (params)                => defaultInstance.toggleLike(params);

export default defaultInstance;
