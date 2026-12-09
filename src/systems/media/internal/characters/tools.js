/**
 * Characters Peer Module — Internal Black-Box Entrypoint
 *
 * Pure, HTTP/Express-free domain tools, repositories, services, upload policies,
 * DTO helpers, and typed errors for standalone characters (`public.character`,
 * `public.character_media`).
 */

import * as identityTools from "#identity/tools";
import { getMediaRepository, isCompletedHttpMedia } from "../media/tools.js";
import {
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
} from "./policies.js";
import { CharacterRepository, characterRepository } from "./db/CharacterRepository.js";
import { CharacterMediaRepository, characterMediaRepository } from "./db/CharacterMediaRepository.js";
import { CharacterService } from "./services/CharacterService.js";
import { CharacterMediaService } from "./services/CharacterMediaService.js";
import {
    formatCharacterMediaItem,
    resolveCharacterSheetMedia,
} from "./services/characterMediaDto.js";
import { setCharacterServices } from "./services/serviceAccessor.js";
import {
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
} from "./errors.js";

export function configureCharacters(services = {}) {
    setCharacterServices(services);
}

const CHARACTER_VISUAL_ROLE_PRIORITY = Object.freeze([
    "sheet",
    "detail",
]);
const CHARACTER_SHEET_ROLES = new Set(["sheet"]);

function parseCharacterMediaTimestampMs(item) {
    const raw = item?.created_at || item?.character_media_created_at || item?.create_time || null;
    if (!raw) return -Infinity;
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? -Infinity : ms;
}

export async function resolveCharacterVisualMedia(characterId, { charMediaRepo, mediaRepository = null } = {}) {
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
    for (let i = 0; i < rawRows.length; i++) {
        const item = rawRows[i];
        if (!item) continue;
        if (item.status !== undefined || item.url !== undefined) {
            hydrated.push({ item, index: i });
            continue;
        }
        const itemId = item.media_id || item.id;
        const mRepo = getMediaRepoSafe();
        if (itemId && typeof mRepo?.findById === "function") {
            const full = await mRepo.findById(itemId).catch(() => null);
            if (full) {
                hydrated.push({ item: { ...item, ...full, id: full.id || itemId }, index: i });
                continue;
            }
        }
        hydrated.push({ item, index: i });
    }

    const rolePriority = new Map(CHARACTER_VISUAL_ROLE_PRIORITY.map((r, idx) => [r, idx]));
    const defaultRank = rolePriority.size;

    const validEntries = hydrated.filter(({ item }) => isCompletedHttpMedia(item));
    validEntries.sort((a, b) => {
        const aRole = String(a.item.role || a.item.mediaRole || "").toLowerCase();
        const bRole = String(b.item.role || b.item.mediaRole || "").toLowerCase();
        const aRank = rolePriority.has(aRole) ? rolePriority.get(aRole) : defaultRank;
        const bRank = rolePriority.has(bRole) ? rolePriority.get(bRole) : defaultRank;
        if (aRank !== bRank) return aRank - bRank;

        if (aRole === "sheet" && bRole === "sheet") {
            const aTs = parseCharacterMediaTimestampMs(a.item);
            const bTs = parseCharacterMediaTimestampMs(b.item);
            if (aTs !== bTs) return bTs - aTs;
            return b.index - a.index;
        }

        return a.index - b.index;
    });

    const seenUrls = new Set();
    const results = [];
    for (const { item } of validEntries) {
        const url = item.url.trim();
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        results.push({
            mediaId: item.media_id || item.id || null,
            id: item.media_id || item.id || null,
            url,
            role: item.role || item.mediaRole || null,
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
        .filter((m) => CHARACTER_SHEET_ROLES.has(String(m.role || "").toLowerCase()))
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

export {
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
    formatCharacterMediaItem,
    resolveCharacterSheetMedia,
    CharacterRepository,
    CharacterMediaRepository,
    CharacterService,
    CharacterMediaService,
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
};
