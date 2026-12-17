/**
 * Elements Peer Module — Internal Black-Box Entrypoint
 *
 * Pure, HTTP/Express-free domain tools, repositories, services, upload policies,
 * DTO helpers, and typed errors for standalone elements (`public.element`,
 * `public.element_media`).
 */

import * as identityTools from "#identity/tools";
import { getMediaRepository, isCompletedHttpMedia } from "../media/tools.js";
import { ELEMENT_REFERENCE_UPLOAD_POLICY } from "./policies.js";
import { ElementRepository, elementRepository } from "./db/ElementRepository.js";
import { ElementMediaRepository, elementMediaRepository } from "./db/ElementMediaRepository.js";
import { ElementService } from "./services/ElementService.js";
import { ElementMediaService } from "./services/ElementMediaService.js";
import { ElementAnalysisService } from "./services/ElementAnalysisService.js";
import {
    formatElementMediaItem,
    resolveElementCoverMedia,
    toV1ElementMediaItem,
    toV1ElementDto,
} from "./services/elementMediaDto.js";
import {
    setElementServices,
    getElementService,
    getElementMediaService,
} from "./services/serviceAccessor.js";
import {
    ElementsError,
    ElementsValidationError,
    ElementsNotFoundError,
    ElementsConflictError,
    ElementsUnauthorizedError,
} from "./errors.js";

export function configureElements(services = {}) {
    setElementServices(services);
}

const LEGACY_FORBIDDEN_KEYS = [
    "role",
    "is_primary",
    "isPrimary",
    "primary_media_id",
    "primaryMediaId",
    "primary_media_url",
    "primaryMediaUrl",
];

function assertRequiredString(value, field, message) {
    if (typeof value !== "string" || !value.trim()) {
        throw new ElementsValidationError(message, { field });
    }
    return value.trim();
}

function stripLegacyElementKeys(obj) {
    if (!obj || typeof obj !== "object") return obj;
    const clean = { ...obj };
    for (const key of LEGACY_FORBIDDEN_KEYS) {
        delete clean[key];
    }
    return clean;
}

function normalizeElementDto(rawElement, { requireMediaArray = false } = {}) {
    if (!rawElement || typeof rawElement !== "object") return rawElement;
    const clean = stripLegacyElementKeys(rawElement);

    if (Array.isArray(rawElement.media)) {
        const formattedMedia = rawElement.media.map((item) =>
            formatElementMediaItem({
                row: item,
                elementId: clean.id || null,
                projectId: clean.project_id || null,
            })
        );
        const { coverMediaId, coverMediaUrl } = resolveElementCoverMedia(formattedMedia);
        const referenceImages = formattedMedia.map((m) => m.url).filter(Boolean);

        return {
            ...clean,
            is_favorited: Boolean(clean.is_favorited),
            cover_media_id: coverMediaId,
            coverMediaId,
            cover_media_url: coverMediaUrl,
            coverMediaUrl,
            reference_images: referenceImages,
            reference_images_count: formattedMedia.length,
            source_images_count: formattedMedia.length,
            media: formattedMedia,
        };
    }

    const coverMediaId = clean.cover_media_id ?? clean.coverMediaId ?? null;
    const coverMediaUrl = clean.cover_media_url ?? clean.coverMediaUrl ?? null;

    return {
        ...clean,
        ...(clean.is_favorited !== undefined ? { is_favorited: Boolean(clean.is_favorited) } : {}),
        cover_media_id: coverMediaId,
        coverMediaId,
        cover_media_url: coverMediaUrl,
        coverMediaUrl,
        ...(requireMediaArray ? { media: [] } : {}),
    };
}

/**
 * Create a standalone Element in `public.elements` with optional initial reference images.
 */
export async function createElement({
    projectId,
    userId,
    name,
    description = "",
    elementType = undefined,
    tags = [],
    images = undefined,
    imageUrls = undefined,
    sourceImages = undefined,
    elementService = null,
} = {}) {
    const resolvedProjectId = assertRequiredString(
        projectId,
        "projectId",
        "projectId is required to create an element"
    );
    const resolvedUserId = assertRequiredString(
        userId,
        "userId",
        "userId is required to create an element"
    );
    const resolvedName = assertRequiredString(
        name,
        "name",
        "name is required to create an element"
    );

    const service = elementService || getElementService();
    const result = await service.createElement({
        projectId: resolvedProjectId,
        userId: resolvedUserId,
        name: resolvedName,
        description,
        tags,
        ...(elementType !== undefined ? { element_type: elementType } : {}),
        ...(images !== undefined ? { images } : {}),
        ...(imageUrls !== undefined ? { imageUrls } : {}),
        ...(sourceImages !== undefined ? { sourceImages } : {}),
    });

    if (result && typeof result === "object" && result.element) {
        const element = normalizeElementDto(result.element);
        const media = Array.isArray(result.media)
            ? result.media.map((item) => stripLegacyElementKeys(item))
            : [];
        return { ...result, element, media };
    }

    return normalizeElementDto(result);
}

async function hydrateElementMediaRows(rawRows = [], { mediaRepository = null } = {}) {
    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

    let activeMediaRepo = mediaRepository;
    const getMediaRepoSafe = () => {
        if (activeMediaRepo) return activeMediaRepo;
        try {
            activeMediaRepo = getMediaRepository();
        } catch {
            activeMediaRepo = null;
        }
        return activeMediaRepo;
    };

    const hydrated = [];
    for (const item of rawRows) {
        if (!item) continue;
        if (item.url !== undefined || item.status !== undefined) {
            hydrated.push(item);
            continue;
        }
        const mediaId = item.media_id || item.mediaId || item.id;
        const mRepo = getMediaRepoSafe();
        if (mediaId && typeof mRepo?.findById === "function") {
            const full = await mRepo.findById(mediaId).catch(() => null);
            if (full) {
                hydrated.push({
                    ...full,
                    ...item,
                    id: full.id || mediaId,
                    url: full.url ?? item.url ?? null,
                    status: full.status ?? item.status,
                });
                continue;
            }
        }
        hydrated.push(item);
    }

    return hydrated;
}

/**
 * Retrieve a hydrated standalone Element DTO by ID (or null if missing).
 * Enforces fail-closed ownership when `userId` is provided.
 */
export async function getElementById({
    elementId,
    userId = null,
    elementService = null,
    elementRepository: elementRepoOverride = null,
    elementMediaRepository: elemMediaRepoOverride = null,
    mediaRepository = null,
} = {}) {
    const resolvedElementId = assertRequiredString(
        elementId,
        "elementId",
        "elementId is required to retrieve an element"
    );

    const hasRepoOverrides = Boolean(
        !elementService &&
        (elementRepoOverride || elemMediaRepoOverride || mediaRepository)
    );

    if (hasRepoOverrides) {
        if (userId) {
            await identityTools.assertOwns("element", resolvedElementId, userId);
        }

        const repo = elementRepoOverride || elementRepository;
        const record =
            typeof repo?.resolveRecord === "function"
                ? await repo.resolveRecord(resolvedElementId)
                : typeof repo?.findById === "function"
                    ? await repo.findById(resolvedElementId)
                    : null;

        if (!record) return null;

        const linkRepo = elemMediaRepoOverride || elementMediaRepository;
        const rawLinks =
            typeof linkRepo?.findByElement === "function"
                ? (await linkRepo.findByElement(record.id || resolvedElementId).catch(() => [])) || []
                : [];
        const hydratedLinks = await hydrateElementMediaRows(rawLinks, { mediaRepository });

        return normalizeElementDto({ ...record, media: hydratedLinks }, { requireMediaArray: true });
    }

    const service = elementService || getElementService();
    let result;
    try {
        result = await service.getElementById(resolvedElementId, { userId });
    } catch (err) {
        if (err instanceof ElementsNotFoundError) {
            return null;
        }
        throw err;
    }

    if (!result) return null;
    return normalizeElementDto(result, { requireMediaArray: true });
}

async function loadElementLinksMap(elementIds = [], { elementMediaRepo = null } = {}) {
    const linksByElement = new Map();
    if (!Array.isArray(elementIds) || elementIds.length === 0) return linksByElement;

    const linkRepo = elementMediaRepo || elementMediaRepository;
    if (typeof linkRepo?.findByElementIds === "function") {
        const allLinks = (await linkRepo.findByElementIds(elementIds).catch(() => [])) || [];
        for (const link of allLinks) {
            const eid = link?.element_id || link?.elementId;
            if (!eid) continue;
            if (!linksByElement.has(eid)) linksByElement.set(eid, []);
            linksByElement.get(eid).push(link);
        }
    } else if (typeof linkRepo?.findByElement === "function") {
        await Promise.all(
            elementIds.map(async (eid) => {
                const elLinks = (await linkRepo.findByElement(eid).catch(() => [])) || [];
                linksByElement.set(eid, elLinks);
            })
        );
    }

    return linksByElement;
}

async function hydrateElementsList(
    elements = [],
    { projectId = null, elementMediaRepo = null, mediaRepository = null } = {}
) {
    const list = Array.isArray(elements) ? elements.filter(Boolean) : [];
    if (list.length === 0) return [];

    const missingElementIds = list
        .filter((el) => !Array.isArray(el.media))
        .map((el) => el.id)
        .filter(Boolean);
    const linksByElement =
        missingElementIds.length > 0
            ? await loadElementLinksMap(missingElementIds, { elementMediaRepo })
            : new Map();

    return Promise.all(
        list.map(async (el) => {
            const rawMedia = Array.isArray(el.media)
                ? el.media
                : linksByElement.get(el.id) || [];
            const hydratedLinks = await hydrateElementMediaRows(rawMedia, { mediaRepository });
            return normalizeElementDto(
                {
                    ...el,
                    ...(projectId && !el.project_id ? { project_id: projectId } : {}),
                    media: hydratedLinks,
                },
                { requireMediaArray: true }
            );
        })
    );
}

/**
 * List hydrated standalone Element DTOs belonging to a project.
 * Enforces project ownership when `userId` is provided.
 */
export async function listProjectElements({
    projectId,
    userId = null,
    elementService = null,
    elementRepository: elementRepoOverride = null,
    elementMediaRepository: elemMediaRepoOverride = null,
    mediaRepository = null,
} = {}) {
    const resolvedProjectId = assertRequiredString(
        projectId,
        "projectId",
        "projectId is required to list project elements"
    );

    const hasRepoOverrides = Boolean(
        !elementService &&
        (elementRepoOverride || elemMediaRepoOverride || mediaRepository)
    );

    if (hasRepoOverrides) {
        if (userId) {
            await identityTools.assertOwns("project", resolvedProjectId, userId);
        }

        const repo = elementRepoOverride || elementRepository;
        const rows =
            typeof repo?.findByProject === "function"
                ? (await repo.findByProject(resolvedProjectId)) || []
                : typeof repo?.list === "function"
                    ? (await repo.list({ projectId: resolvedProjectId })) || []
                    : [];

        return hydrateElementsList(rows, {
            projectId: resolvedProjectId,
            elementMediaRepo: elemMediaRepoOverride || elementMediaRepository,
            mediaRepository,
        });
    }

    const service = elementService || getElementService();
    const items = await service.listProjectElements(resolvedProjectId, { userId });
    return hydrateElementsList(items, {
        projectId: resolvedProjectId,
        elementMediaRepo: elemMediaRepoOverride || service?.db?.elementMedia || elementMediaRepository,
        mediaRepository: mediaRepository || service?.db?.media || null,
    });
}

/**
 * Partially update a standalone Element's metadata/fields via ElementService.
 */
export async function updateElement({
    elementId,
    userId,
    updates = {},
    elementService = null,
} = {}) {
    const resolvedElementId = assertRequiredString(
        elementId,
        "elementId",
        "elementId is required to update an element"
    );
    const resolvedUserId = assertRequiredString(
        userId,
        "userId",
        "userId is required to update an element"
    );
    if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
        throw new ElementsValidationError("updates must be a plain object", { field: "updates" });
    }

    const service = elementService || getElementService();
    const updated = await service.updateElement(resolvedElementId, updates, resolvedUserId);
    return updated ? normalizeElementDto(updated) : updated;
}

/**
 * Delete a standalone Element and safely unlink/reap orphan media via ElementService.
 */
export async function deleteElement({
    elementId,
    userId,
    elementService = null,
} = {}) {
    const resolvedElementId = assertRequiredString(
        elementId,
        "elementId",
        "elementId is required to delete an element"
    );
    const resolvedUserId = assertRequiredString(
        userId,
        "userId",
        "userId is required to delete an element"
    );

    const service = elementService || getElementService();
    return service.deleteElement(resolvedElementId, resolvedUserId);
}

/**
 * Attach a reference media item (file, mediaId, or imageUrl) to a standalone Element.
 * Enforces flat max 6 images and pure `is_cover` auto-cover semantics via ElementService.
 */
export async function addElementMedia({
    elementId,
    userId,
    file = null,
    mediaId = null,
    imageUrl = null,
    projectId = null,
    elementService = null,
} = {}) {
    const resolvedElementId = assertRequiredString(
        elementId,
        "elementId",
        "elementId is required to add element media"
    );
    const resolvedUserId = assertRequiredString(
        userId,
        "userId",
        "userId is required to add element media"
    );
    const normalizedMediaId = typeof mediaId === "string" && mediaId.trim() ? mediaId.trim() : null;
    const normalizedImageUrl = typeof imageUrl === "string" && imageUrl.trim() ? imageUrl.trim() : null;
    if (!file && !normalizedMediaId && !normalizedImageUrl) {
        throw new ElementsValidationError(
            "file, mediaId, or imageUrl is required to add element media",
            { field: "media" }
        );
    }

    const service = elementService || getElementService();
    const result = await service.addImageToElement({
        elementId: resolvedElementId,
        userId: resolvedUserId,
        file,
        mediaId: normalizedMediaId,
        imageUrl: normalizedImageUrl,
        projectId,
    });

    if (result && typeof result === "object" && result.media) {
        return {
            ...result,
            media: stripLegacyElementKeys(result.media),
        };
    }

    return stripLegacyElementKeys(result);
}

/**
 * Remove a reference media item from a standalone Element via ElementMediaService.
 * Uses 3-table safe orphan reaping and preserves zero auto-promotion when the active cover is deleted.
 */
export async function removeElementMedia({
    elementId,
    mediaId,
    userId,
    elementMediaService = null,
    elementService = null,
} = {}) {
    const resolvedElementId = assertRequiredString(
        elementId,
        "elementId",
        "elementId is required to remove element media"
    );
    const resolvedMediaId = assertRequiredString(
        mediaId,
        "mediaId",
        "mediaId is required to remove element media"
    );
    const resolvedUserId = assertRequiredString(
        userId,
        "userId",
        "userId is required to remove element media"
    );

    const mediaService =
        elementMediaService ||
        elementService?.mediaService ||
        (typeof elementService?.removeReferenceMedia === "function" ? elementService : null) ||
        getElementMediaService();

    return mediaService.removeReferenceMedia({
        elementId: resolvedElementId,
        mediaId: resolvedMediaId,
        userId: resolvedUserId,
    });
}

/**
 * Explicitly set (or clear when `mediaId === null`) the cover media for a standalone Element.
 */
export async function setElementCover({
    elementId,
    mediaId,
    userId,
    elementService = null,
} = {}) {
    const resolvedElementId = assertRequiredString(
        elementId,
        "elementId",
        "elementId is required to set element cover"
    );
    const resolvedUserId = assertRequiredString(
        userId,
        "userId",
        "userId is required to set element cover"
    );

    let resolvedMediaId;
    if (mediaId === null) {
        resolvedMediaId = null;
    } else if (typeof mediaId === "string" && mediaId.trim()) {
        resolvedMediaId = mediaId.trim();
    } else {
        throw new ElementsValidationError("mediaId is required to set element cover", {
            field: "mediaId",
        });
    }

    const service = elementService || getElementService();
    const updated = await service.setElementCover({
        elementId: resolvedElementId,
        mediaId: resolvedMediaId,
        userId: resolvedUserId,
    });

    return updated ? normalizeElementDto(updated) : updated;
}

export async function resolveElementVisualMedia(elementId, { elemMediaRepo, mediaRepository = null } = {}) {
    const repo = elemMediaRepo || elementMediaRepository;
    if (!elementId || !repo || typeof repo.findByElement !== "function") {
        return [];
    }

    let rawRows = [];
    try {
        rawRows = (await repo.findByElement(elementId)) || [];
    } catch {
        return [];
    }

    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

    const hydrated = await hydrateElementMediaRows(rawRows, { mediaRepository });

    const validItems = hydrated.filter(isCompletedHttpMedia);
    validItems.sort((a, b) => {
        const aCover = a.is_cover === true || a.isCover === true ? 0 : 1;
        const bCover = b.is_cover === true || b.isCover === true ? 0 : 1;
        return aCover - bCover;
    });

    const seenUrls = new Set();
    const results = [];
    for (const item of validItems) {
        const url = item.url.trim();
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        results.push({
            mediaId: item.media_id || item.id || null,
            id: item.media_id || item.id || null,
            url,
            isCover: Boolean(item.is_cover === true || item.isCover === true),
            status: item.status,
        });
    }

    return results;
}

/**
 * Retrieves formatted element prompt context (traits, guidelines, visual reference URLs from `element_media`).
 *
 * @param {object} input
 * @param {string[]} input.elementIds - Array of element UUIDs
 * @param {string} [input.userId] - Optional caller user ID for ownership validation
 * @param {object} [input.elementMediaRepository] - Optional repository override (testing)
 * @param {object} [input.mediaRepository] - Optional repository override (testing)
 * @returns {Promise<{ elements: Array<{ id: string, elementId: string, workflowId: string|null, name: string, description: string, guidelines: string, referenceMediaUrls: string[] }>, referenceMediaUrls: string[] }>}
 */
export async function getElementPromptContext({
    elementIds = [],
    userId = null,
    elementMediaRepository: elemMediaRepoOverride = null,
    mediaRepository = null,
} = {}) {
    if (!Array.isArray(elementIds) || elementIds.length === 0) {
        return {
            elements: [],
            referenceMediaUrls: [],
        };
    }

    const elements = [];
    const allReferenceUrls = [];

    for (const elemId of elementIds) {
        if (!elemId) continue;

        if (userId) {
            await identityTools.assertOwns("element", elemId, userId);
        }

        const record = await elementRepository.resolveRecord(elemId);
        if (!record) {
            throw new ElementsNotFoundError(`Element "${elemId}" not found`, { elementId: elemId });
        }

        const visualMedia = await resolveElementVisualMedia(record.id, {
            elemMediaRepo: elemMediaRepoOverride || elementMediaRepository,
            mediaRepository,
        });

        const urls = visualMedia.map((m) => m.url);

        elements.push({
            id: record.id,
            elementId: record.id,
            workflowId: null,
            name: record.name || "",
            description: record.description || "",
            guidelines: record.guidelines || "",
            referenceMediaUrls: urls,
        });

        allReferenceUrls.push(...urls);
    }

    return {
        elements,
        referenceMediaUrls: [...new Set(allReferenceUrls)],
    };
}

/**
 * Validates that all given element IDs exist and belong to the user.
 *
 * @param {object} input
 * @param {string[]} input.elementIds
 * @param {string} [input.userId]
 * @returns {Promise<boolean>}
 */
export async function validateElementsExist({ elementIds = [], userId = null } = {}) {
    if (!Array.isArray(elementIds) || elementIds.length === 0) {
        throw new ElementsValidationError("elementIds must be a non-empty array", { field: "elementIds" });
    }

    for (const elemId of elementIds) {
        if (!elemId) {
            throw new ElementsValidationError("Invalid element ID in array", { field: "elementIds" });
        }

        if (userId) {
            await identityTools.assertOwns("element", elemId, userId);
        }

        const record = await elementRepository.resolveRecord(elemId);
        if (!record) {
            throw new ElementsNotFoundError(`Element "${elemId}" not found`, { elementId: elemId });
        }
    }

    return true;
}

export {
    ELEMENT_REFERENCE_UPLOAD_POLICY,
    formatElementMediaItem,
    resolveElementCoverMedia,
    toV1ElementMediaItem,
    toV1ElementDto,
    ElementRepository,
    ElementMediaRepository,
    ElementService,
    ElementMediaService,
    ElementAnalysisService,
    ElementsError,
    ElementsValidationError,
    ElementsNotFoundError,
    ElementsConflictError,
    ElementsUnauthorizedError,
};
