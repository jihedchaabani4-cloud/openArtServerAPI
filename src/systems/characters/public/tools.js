/**
 * System 6: Characters — Public Tools Gateway (#characters/tools)
 *
 * Sealed surface exposing ONLY inter-system plain DTO operations for character
 * context extraction & existence validation, composition-root service/repository wiring,
 * and canonical Characters*Error classes.
 */

import * as identityTools from "#identity/tools";
import { getMediaRepository, MEDIA_WORKFLOW_STATUS } from "#media/tools";
import { CharacterRepository, characterRepository } from "../internal/db/CharacterRepository.js";
import { CharacterMediaRepository, characterMediaRepository } from "../internal/db/CharacterMediaRepository.js";
import { CharacterService } from "../internal/services/CharacterService.js";
import { CharacterMediaService } from "../internal/services/CharacterMediaService.js";
import {
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
} from "../internal/errors.js";
import { setCharacterServices } from "../internal/services/serviceAccessor.js";

export function configureCharacters(services = {}) {
    setCharacterServices(services);
}

// ── Inter-System Tools Functions ──────────────────────────────────────────────

const CHARACTER_VISUAL_ROLE_PRIORITY = Object.freeze([
    "sheet",
    "turnaround",
    "avatar",
    "detail",
    "reference",
    "output",
    "original",
]);
const SHEET_ROLES = new Set(["sheet", "turnaround", "avatar"]);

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

async function resolveCharacterVisualMedia(characterId, { charMediaRepo, mediaRepository = null } = {}) {
    const repo = charMediaRepo || characterMediaRepository;
    if (!characterId || !repo || typeof repo.findByCharacter !== "function") {
        return [];
    }

    let rawRows = [];
    try {
        rawRows = (await repo.findByCharacter(characterId)) || [];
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

    const rolePriority = new Map(CHARACTER_VISUAL_ROLE_PRIORITY.map((r, idx) => [r, idx]));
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
 * Retrieves normalized prompt context (traits, description, visual references from `character_media`)
 * for a character.
 *
 * @param {object} input
 * @param {string} input.characterId - Target character UUID
 * @param {string} [input.userId] - Optional owner userId for access control assertion
 * @param {object} [input.characterMediaRepository] - Optional repository override (testing)
 * @param {object} [input.mediaRepository] - Optional repository override (testing)
 * @returns {Promise<{ id: string, characterId: string, workflowId: string|null, name: string, description: string, traits: object, referenceMediaUrls: string[], sheetImages: string[], detailImages: string[] }>}
 */
export async function getCharacterPromptContext({
    characterId,
    userId = null,
    characterMediaRepository: charMediaRepoOverride = null,
    mediaRepository = null,
} = {}) {
    if (!characterId) {
        throw new CharactersValidationError("characterId is required to retrieve prompt context", {
            field: "characterId",
        });
    }

    if (userId) {
        await identityTools.assertOwns("character", characterId, userId);
    }

    const char = await characterRepository.findByCharacterId(characterId);
    if (!char) {
        throw new CharactersNotFoundError(`Character "${characterId}" not found`, { characterId });
    }

    const resolvedId = char.id || characterId;
    const profile = char.profile && typeof char.profile === "object" ? char.profile : {};
    const traits = (char.traits && typeof char.traits === "object" ? char.traits : null)
        || (profile.traits && typeof profile.traits === "object" ? profile.traits : {});

    const visualMedia = await resolveCharacterVisualMedia(resolvedId, {
        charMediaRepo: charMediaRepoOverride || characterMediaRepository,
        mediaRepository,
    });

    const referenceMediaUrls = visualMedia.map((m) => m.url);
    const sheetImages = visualMedia
        .filter((m) => m.isPrimary === true || SHEET_ROLES.has(String(m.role || "").toLowerCase()))
        .map((m) => m.url);
    const detailImages = visualMedia
        .filter((m) => !sheetImages.includes(m.url))
        .map((m) => m.url);

    return {
        id: resolvedId,
        characterId: resolvedId,
        workflowId: null,
        name: char.name || char.title || "",
        description: char.description || char.character_info || "",
        traits,
        referenceMediaUrls,
        sheetImages,
        detailImages,
    };
}

/**
 * Validates that a character exists and is accessible to the calling user.
 *
 * @param {object} input
 * @param {string} input.characterId
 * @param {string} [input.userId]
 * @returns {Promise<boolean>}
 */
export async function validateCharacterExists({ characterId, userId = null } = {}) {
    if (!characterId) {
        throw new CharactersValidationError("characterId is required for validation", {
            field: "characterId",
        });
    }

    const char = await characterRepository.findByCharacterId(characterId);
    if (!char) {
        throw new CharactersNotFoundError(`Character "${characterId}" not found`, { characterId });
    }

    if (userId) {
        await identityTools.assertOwns("character", characterId, userId);
    }

    return true;
}

// ── Sealed Public Surface Exports ─────────────────────────────────────────────

export {
    CharacterService,
    CharacterMediaService,
    CharacterRepository,
    CharacterMediaRepository,
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
};
