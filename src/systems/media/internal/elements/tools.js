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
} from "./services/elementMediaDto.js";
import { setElementServices } from "./services/serviceAccessor.js";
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
        if (item.status !== undefined || item.url !== undefined) {
            hydrated.push(item);
            continue;
        }
        const itemId = item.media_id || item.id;
        const mRepo = getMediaRepoSafe();
        if (itemId && typeof mRepo?.findById === "function") {
            const full = await mRepo.findById(itemId).catch(() => null);
            if (full) {
                hydrated.push({ ...item, ...full, id: full.id || itemId });
                continue;
            }
        }
        hydrated.push(item);
    }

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
