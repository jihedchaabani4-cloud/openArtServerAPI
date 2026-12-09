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

export default {
    formatCharacterMediaItem,
    resolveCharacterSheetMedia,
};
