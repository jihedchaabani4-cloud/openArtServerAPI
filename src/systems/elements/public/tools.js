/**
 * System 7: Elements — Public Tools Gateway (#elements/tools)
 *
 * Sealed surface exposing ONLY inter-system DTO operations for element prompt
 * context extraction and existence validation, composition-root service/repo
 * constructors, and the 5 canonical Elements*Error classes.
 */

import * as identityTools from "#identity/tools";
import { getMediaRepository, MEDIA_WORKFLOW_STATUS } from "#media/tools";
import { ElementRepository, elementRepository } from "../internal/db/ElementRepository.js";
import { ElementMediaRepository, elementMediaRepository } from "../internal/db/ElementMediaRepository.js";
import { ElementService } from "../internal/services/ElementService.js";
import { ElementMediaService } from "../internal/services/ElementMediaService.js";
import { ElementAnalysisService } from "../internal/services/ElementAnalysisService.js";
import {
    ElementsError,
    ElementsValidationError,
    ElementsNotFoundError,
    ElementsConflictError,
    ElementsUnauthorizedError,
} from "../internal/errors.js";
import { setElementServices } from "../internal/services/serviceAccessor.js";

export function configureElements(services = {}) {
    setElementServices(services);
}

// ── Inter-System Tools Functions ──────────────────────────────────────────────

const ELEMENT_VISUAL_ROLE_PRIORITY = Object.freeze([
    "detail",
    "reference",
    "sheet",
    "output",
    "original",
]);

function isValidHttpUrl(value) {
    if (typeof value !== "string") return false;
    const trimmed = value.trim();
    return trimmed.startsWith("http://") || trimmed.startsWith("https://");
}

function isCompletedHttpMedia(item) {
    return Boolean(
        item &&
        item.status === MEDIA_WORKFLOW_STATUS.SUCCESS &&
        isValidHttpUrl(item.url)
    );
}

async function resolveElementVisualMedia(elementId, { elemMediaRepo, mediaRepository = null } = {}) {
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

    const rolePriority = new Map(ELEMENT_VISUAL_ROLE_PRIORITY.map((r, idx) => [r, idx]));
    const defaultRank = rolePriority.size;

    const validItems = hydrated.filter(isCompletedHttpMedia);
    validItems.sort((a, b) => {
        const aPrimary = a.is_primary === true || a.isPrimary === true ? 0 : 1;
        const bPrimary = b.is_primary === true || b.isPrimary === true ? 0 : 1;
        if (aPrimary !== bPrimary) return aPrimary - bPrimary;

        const aRole = String(a.role || a.mediaRole || "").toLowerCase();
        const bRole = String(b.role || b.mediaRole || "").toLowerCase();
        const aRank = rolePriority.has(aRole) ? rolePriority.get(aRole) : defaultRank;
        const bRank = rolePriority.has(bRole) ? rolePriority.get(bRole) : defaultRank;
        return aRank - bRank;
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
            role: item.role || item.mediaRole || null,
            isPrimary: Boolean(item.is_primary === true || item.isPrimary === true),
            status: item.status,
        });
    }

    return results;
}

/**
 * Retrieves formatted element prompt context (traits, guidelines, visual reference URLs from `element_media`).
 *
 * @param {object} input
 * @param {string[]} input.elementIds - Array of element UUIDs (or legacy workflow_id)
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
            workflowId: record.workflow_id || null,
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

// ── Sealed Public Surface Exports ─────────────────────────────────────────────

export {
    ElementService,
    ElementMediaService,
    ElementAnalysisService,
    ElementRepository,
    ElementMediaRepository,
    ElementsError,
    ElementsValidationError,
    ElementsNotFoundError,
    ElementsConflictError,
    ElementsUnauthorizedError,
};
