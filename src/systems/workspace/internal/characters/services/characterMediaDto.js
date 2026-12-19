/**
 * System 4 (Media / Characters) — Pure Character Media DTO & Sheet Resolution Helpers (Internal)
 *
 * Canonical black-box formatting and latest-sheet resolution for `public.character_media`.
 * Uses exclusively `role` (`'sheet' | 'detail'`) with ZERO `is_primary` state.
 */

const VALID_CHARACTER_ROLES = new Set(["sheet", "detail"]);

function normalizeMediaStatus(status, url) {
    return status || (url ? "success" : "processing");
}

function normalizeCharacterMediaRole(rawRole) {
    const normalized = typeof rawRole === "string" ? rawRole.trim().toLowerCase() : "";
    return VALID_CHARACTER_ROLES.has(normalized) ? normalized : "detail";
}

function resolveCharacterMediaId(row, mediaRecord = null) {
    if (row && typeof row === "object") {
        const embedded = Array.isArray(row.media) ? row.media[0] : row.media;
        return row.media_id || row.mediaId || mediaRecord?.id || embedded?.id || row.id || null;
    }
    return mediaRecord?.id || null;
}

function parseTimestampMs(item) {
    const raw =
        item?.created_at ||
        item?.character_media_created_at ||
        item?.create_time ||
        null;
    if (!raw) return -Infinity;
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? -Infinity : ms;
}

/**
 * Formats a character media junction row + media record into a truthful character media DTO.
 * Exposes `role` and `mediaRole` (`'sheet' | 'detail'`) with ZERO `is_primary`/`isPrimary` fields.
 *
 * @param {object} params
 * @param {object|null} [params.row]
 * @param {object|null} [params.mediaRecord]
 * @param {string|null} [params.characterId]
 * @param {string|null} [params.projectId]
 * @returns {object}
 */
export function formatCharacterMediaItem({
    row = null,
    mediaRecord = null,
    characterId = null,
    projectId = null,
} = {}) {
    const embedded = Array.isArray(row?.media) ? row.media[0] : (row?.media || null);
    const mediaId = resolveCharacterMediaId(row, mediaRecord);
    const resolvedCharacterId = characterId || row?.character_id || row?.characterId || null;
    const m = mediaRecord || embedded || row || {};

    const mediaMeta =
        (m.mediaMetadata && typeof m.mediaMetadata === "object" && !Array.isArray(m.mediaMetadata) ? m.mediaMetadata : null) ||
        (m.metadata && typeof m.metadata === "object" && !Array.isArray(m.metadata) ? m.metadata : {});
    const relMeta =
        row?.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) && row !== m
            ? row.metadata
            : {};

    const url = m.url ?? embedded?.url ?? row?.url ?? null;
    const status = normalizeMediaStatus(m.status ?? embedded?.status ?? row?.status, url);
    const mimeType = m.mime_type ?? embedded?.mime_type ?? row?.mime_type ?? null;
    const rawMediaType = m.media_type ?? embedded?.media_type ?? row?.media_type ?? null;
    const isAudio =
        rawMediaType === "audio" ||
        (typeof mimeType === "string" && mimeType.toLowerCase().startsWith("audio/")) ||
        Boolean(url && /\.(mp3|wav|m4a|ogg|flac|aac|opus|weba)(\?|$)/i.test(url));
    const isVideo =
        !isAudio &&
        (rawMediaType === "video" || Boolean(url && /\.(mp4|webm|mov|m4v)(\?|$)/i.test(url)));
    const resolvedMediaType = rawMediaType || (isAudio ? "audio" : isVideo ? "video" : "image");

    const rawWidth =
        m.width !== undefined ? m.width : (embedded?.width !== undefined ? embedded.width : (mediaMeta.width ?? null));
    const rawHeight =
        m.height !== undefined ? m.height : (embedded?.height !== undefined ? embedded.height : (mediaMeta.height ?? null));
    const fileSize =
        m.file_size !== undefined ? m.file_size : (embedded?.file_size !== undefined ? embedded.file_size : row?.file_size);

    const role = normalizeCharacterMediaRole(row?.role ?? row?.mediaRole);
    const createdAt =
        row?.created_at ||
        row?.character_media_created_at ||
        m.create_time ||
        null;

    return {
        id: mediaId,
        media_id: mediaId,
        mediaId,
        character_id: resolvedCharacterId,
        characterId: resolvedCharacterId,
        projectId: m.project_id || projectId || null,
        url,
        file_url: url,
        status,
        error: m.error_message || null,
        role,
        mediaRole: role,
        media_type: resolvedMediaType,
        mediaType: resolvedMediaType,
        ...(mimeType ? { mime_type: mimeType, mimeType } : {}),
        ...(fileSize !== undefined && fileSize !== null ? { file_size: fileSize, fileSize } : {}),
        width: isAudio ? null : rawWidth,
        height: isAudio ? null : rawHeight,
        metadata: { ...mediaMeta, ...relMeta },
        step_id: m.step_id ?? embedded?.step_id ?? null,
        create_time: m.create_time || createdAt,
        created_at: createdAt,
    };
}

/**
 * Selects the canonical sheet media from a character's media list:
 *   - Filters exclusively to `role === 'sheet'`
 *   - Orders by `created_at DESC` (with deterministic later-index tie-breaker)
 *   - Prefers items where `status !== 'failed'`, falling back to latest `sheet` if all failed
 *   - Returns `{ sheetMedia: null, sheetMediaId: null, sheetMediaUrl: null }` if none exist
 *
 * @param {Array<object>} [mediaItems=[]]
 * @returns {{ sheetMedia: object|null, sheetMediaId: string|null, sheetMediaUrl: string|null }}
 */
export function resolveCharacterSheetMedia(mediaItems = []) {
    if (!Array.isArray(mediaItems) || mediaItems.length === 0) {
        return { sheetMedia: null, sheetMediaId: null, sheetMediaUrl: null };
    }

    const sheetEntries = [];
    for (let i = 0; i < mediaItems.length; i++) {
        const item = mediaItems[i];
        if (!item || typeof item !== "object") continue;
        const role = String(item.role || item.mediaRole || "").trim().toLowerCase();
        if (role !== "sheet") continue;
        sheetEntries.push({ item, index: i, ts: parseTimestampMs(item) });
    }

    if (sheetEntries.length === 0) {
        return { sheetMedia: null, sheetMediaId: null, sheetMediaUrl: null };
    }

    sheetEntries.sort((a, b) => {
        if (a.ts !== b.ts) return b.ts - a.ts;
        return b.index - a.index;
    });

    const preferred =
        sheetEntries.find((entry) => String(entry.item.status || "").trim().toLowerCase() !== "failed") ||
        sheetEntries[0];

    const sheetMedia = preferred.item;
    const sheetMediaId = sheetMedia.id || sheetMedia.media_id || sheetMedia.mediaId || null;
    const sheetMediaUrl = sheetMedia.url || sheetMedia.file_url || null;

    return {
        sheetMedia,
        sheetMediaId,
        sheetMediaUrl,
    };
}

/**
 * Formats a character media row into the canonical /v1 Character Media DTO.
 * 100% snake_case, pure `role: "sheet" | "detail"`, ZERO `is_primary` or camelCase mirrors.
 *
 * @param {object} item
 * @returns {{
 *   media_id: string|null,
 *   role: "sheet"|"detail",
 *   url: string|null,
 *   status: string,
 *   media_type: string,
 *   mime_type: string|null,
 *   width: number|null,
 *   height: number|null,
 *   created_at: string|null,
 * }}
 */
export function toV1CharacterMediaItem(item) {
    const formatted = formatCharacterMediaItem({ row: item });
    const role = formatted.role === "sheet" ? "sheet" : "detail";
    return {
        media_id: formatted.media_id ?? null,
        role,
        url: formatted.url ?? null,
        status: formatted.status ?? "processing",
        media_type: formatted.media_type ?? "image",
        mime_type: formatted.mime_type ?? null,
        width: formatted.width ?? null,
        height: formatted.height ?? null,
        created_at: formatted.created_at ?? null,
    };
}

/**
 * Formats a hydrated character row + optional media array into the canonical /v1 Character DTO.
 * Pure `role: "sheet" | "detail"`, ZERO `is_primary`, ZERO `primary_media_*`,
 * ZERO legacy `title`/`character_info`/hardcoded `style: "Realistic"`, ZERO camelCase mirrors.
 *
 * @param {object} hydratedChar
 * @param {Array<object>} [mediaItems]
 * @returns {object}
 */
export function toV1CharacterDto(hydratedChar, mediaItems = undefined) {
    if (!hydratedChar || typeof hydratedChar !== "object") return null;

    const rawProfile =
        hydratedChar.profile &&
        typeof hydratedChar.profile === "object" &&
        !Array.isArray(hydratedChar.profile)
            ? hydratedChar.profile
            : {};

    const profile = {
        archetype: rawProfile.archetype ?? null,
        gender: rawProfile.gender ?? null,
        style: rawProfile.style ?? null,
        traits:
            rawProfile.traits &&
            typeof rawProfile.traits === "object" &&
            !Array.isArray(rawProfile.traits)
                ? { ...rawProfile.traits }
                : {},
        keywords: Array.isArray(rawProfile.keywords) ? [...rawProfile.keywords] : [],
        guidelines: Array.isArray(rawProfile.guidelines)
            ? [...rawProfile.guidelines]
            : typeof rawProfile.guidelines === "string" && rawProfile.guidelines.trim()
                ? [rawProfile.guidelines.trim()]
                : [],
    };

    const rawMedia = Array.isArray(mediaItems)
        ? mediaItems
        : Array.isArray(hydratedChar.media)
            ? hydratedChar.media
            : [];
    const media = rawMedia.filter(Boolean).map(toV1CharacterMediaItem);
    const { sheetMediaId, sheetMediaUrl } = resolveCharacterSheetMedia(media);

    return {
        id: hydratedChar.id ?? null,
        project_id: hydratedChar.project_id ?? null,
        name: hydratedChar.name ?? "",
        description: hydratedChar.description ?? null,
        favorited: Boolean(hydratedChar.is_favorited ?? hydratedChar.favorited ?? false),
        profile,
        sheet_media_id: sheetMediaId,
        sheet_media_url: sheetMediaUrl,
        media,
        created_at: hydratedChar.created_at ?? null,
        updated_at: hydratedChar.updated_at ?? hydratedChar.created_at ?? null,
    };
}

export default {
    formatCharacterMediaItem,
    resolveCharacterSheetMedia,
    toV1CharacterMediaItem,
    toV1CharacterDto,
};
