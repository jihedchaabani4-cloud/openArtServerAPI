/**
 * Black-Box Element Media DTO & Cover Resolution Helpers
 *
 * Pure formatting and cover selection helpers for `public.element_media` items.
 * Elements use equal images (flat max 6 total, ZERO `role`) and explicit `is_cover`
 * (ZERO `is_primary` compatibility hacks).
 */

import { envConfig } from "#shared";

function normalizeMediaStatus(status, url) {
    return status || (url ? "success" : "processing");
}

function resolveElementMediaId(row, mediaRecord = null) {
    if (row && typeof row === "object") {
        const embedded = Array.isArray(row.media) ? row.media[0] : row.media;
        const fromRow = row.media_id || row.mediaId || embedded?.id || row.id || null;
        if (fromRow) return fromRow;
    }
    if (mediaRecord && typeof mediaRecord === "object") {
        return mediaRecord.id || mediaRecord.media_id || mediaRecord.mediaId || null;
    }
    return null;
}

/**
 * Format an `element_media` junction row (+ optional hydrated `media` record)
 * into a clean, canonical Element Media DTO with `is_cover`/`isCover` only.
 *
 * @param {object} params
 * @param {object} [params.row]
 * @param {object} [params.mediaRecord]
 * @param {string} [params.elementId]
 * @param {string} [params.projectId]
 * @returns {object}
 */
export function formatElementMediaItem({ row = null, mediaRecord = null, elementId = null, projectId = null } = {}) {
    const embedded = Array.isArray(row?.media) ? row.media[0] : (row?.media || null);
    const mediaId = resolveElementMediaId(row, mediaRecord);
    const resolvedElementId = elementId || row?.element_id || row?.elementId || null;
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

    const rawWidth = m.width !== undefined ? m.width : (embedded?.width !== undefined ? embedded.width : (mediaMeta.width ?? null));
    const rawHeight = m.height !== undefined ? m.height : (embedded?.height !== undefined ? embedded.height : (mediaMeta.height ?? null));
    const fileSize = m.file_size !== undefined ? m.file_size : (embedded?.file_size !== undefined ? embedded.file_size : row?.file_size);

    const isCover = Boolean(row?.is_cover === true || row?.isCover === true);
    const createdAt =
        row?.element_media_created_at ||
        row?.created_at ||
        m.create_time ||
        null;

    return {
        id: mediaId,
        media_id: mediaId,
        mediaId,
        element_id: resolvedElementId,
        elementId: resolvedElementId,
        projectId: m.project_id || projectId || null,
        url,
        file_url: url,
        status,
        error: m.error_message || null,
        is_cover: isCover,
        isCover,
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
 * Resolve the explicit cover media item from an element's media items array.
 * Returns null fields when no item has `is_cover === true || isCover === true`.
 *
 * @param {Array<object>} [mediaItems=[]]
 * @returns {{ coverMedia: object|null, coverMediaId: string|null, coverMediaUrl: string|null }}
 */
export function resolveElementCoverMedia(mediaItems = []) {
    if (!Array.isArray(mediaItems) || mediaItems.length === 0) {
        return {
            coverMedia: null,
            coverMediaId: null,
            coverMediaUrl: null,
        };
    }

    const coverMedia =
        mediaItems.find((item) => item && (item.is_cover === true || item.isCover === true)) || null;

    if (!coverMedia) {
        return {
            coverMedia: null,
            coverMediaId: null,
            coverMediaUrl: null,
        };
    }

    return {
        coverMedia,
        coverMediaId: coverMedia.media_id || coverMedia.mediaId || coverMedia.id || null,
        coverMediaUrl: coverMedia.url || coverMedia.file_url || null,
    };
}

/**
 * Formats an `element_media` row into the canonical /v1 Element Media DTO.
 * 100% snake_case, pure `is_cover` only, ZERO `role`, ZERO `is_primary`, ZERO camelCase mirrors.
 *
 * @param {object} item
 * @returns {{
 *   media_id: string|null,
 *   is_cover: boolean,
 *   url: string|null,
 *   status: string,
 *   media_type: string,
 *   mime_type: string|null,
 *   width: number|null,
 *   height: number|null,
 *   created_at: string|null,
 * }}
 */
export function toV1ElementMediaItem(item) {
    const formatted = formatElementMediaItem({ row: item });
    return {
        media_id: formatted.media_id ?? null,
        is_cover: Boolean(formatted.is_cover === true),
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
 * Formats a hydrated element row + optional media array into the canonical /v1 Element DTO.
 * Pure `is_cover` only, flat max 6, ZERO `role`, ZERO `is_primary`, ZERO phantom `tags: []`,
 * ZERO redundant `reference_images`/`source_images_count`, ZERO camelCase mirrors.
 *
 * @param {object} hydratedElem
 * @param {Array<object>} [mediaItems]
 * @param {{ maxMedia?: number }} [options]
 * @returns {object|null}
 */
export function toV1ElementDto(hydratedElem, mediaItems = undefined, { maxMedia } = {}) {
    if (!hydratedElem || typeof hydratedElem !== "object") return null;

    const rawMedia = Array.isArray(mediaItems)
        ? mediaItems
        : Array.isArray(hydratedElem.media)
            ? hydratedElem.media
            : [];
    const media = rawMedia.filter(Boolean).map(toV1ElementMediaItem);
    const { coverMediaId, coverMediaUrl } = resolveElementCoverMedia(media);

    const resolvedMaxMedia =
        typeof maxMedia === "number" && Number.isInteger(maxMedia) && maxMedia > 0
            ? maxMedia
            : envConfig.elementMaxMedia;

    return {
        id: hydratedElem.id ?? null,
        project_id: hydratedElem.project_id ?? null,
        name: hydratedElem.name ?? "",
        description: hydratedElem.description ?? null,
        element_type: hydratedElem.element_type ?? "object",
        guidelines: hydratedElem.guidelines ?? "",
        favorited: Boolean(hydratedElem.is_favorited ?? hydratedElem.favorited ?? false),
        cover_media_id: coverMediaId,
        cover_media_url: coverMediaUrl,
        media_count: media.length,
        max_media: resolvedMaxMedia,
        media,
        created_at: hydratedElem.create_time ?? hydratedElem.created_at ?? null,
    };
}

export default {
    formatElementMediaItem,
    resolveElementCoverMedia,
    toV1ElementMediaItem,
    toV1ElementDto,
};
