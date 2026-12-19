import { toV1MediaDto } from "../../media/tools.js";

function isPlainObject(val) {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function normalizeSourceType(asset) {
  const rawSource =
    asset?.source_type || asset?.sourceType || asset?.workflow_type || asset?.workflowType || null;
  if (!rawSource) return "generation";
  const normalized = String(rawSource).trim().toLowerCase();
  return normalized === "upload" ? "upload" : "generation";
}

/**
 * Maps an asset container database row to a product asset DTO (legacy `#media/tools` shape).
 * Owned by System 4: Media & Storage — Assets.
 *
 * @param {Object} asset - Raw row or asset container record
 * @returns {Object|null}
 */
export function toAssetDto(asset) {
  if (!asset) return null;

  const rawSource =
    asset.source_type || asset.sourceType || asset.workflow_type || asset.workflowType || null;
  const sourceType = rawSource ? String(rawSource).trim().toLowerCase() : null;
  const workflowType =
    asset.workflow_type || asset.workflowType || (sourceType ? sourceType.toUpperCase() : null);

  return {
    id: asset.id,
    projectId: asset.project_id,
    userId: asset.user_id,
    folderId: asset.folder_id || null,
    name: asset.display_name || "Untitled",
    primaryMediaId: asset.primaryMediaId ?? asset.primary_media_id ?? null,
    sourceType,
    sourceAssetId: asset.source_asset_id ?? asset.sourceAssetId ?? null,
    versionNumber: asset.version_number ?? asset.versionNumber ?? null,
    parentMediaId: asset.parent_media_id ?? asset.parentMediaId ?? null,
    workflowType,
    favorited: Boolean(asset.favorited),
    metadata: isPlainObject(asset.metadata) ? asset.metadata : {},
    createdAt: asset.create_time || asset.created_at || null,
    updatedAt: asset.update_time || asset.updated_at || null,
  };
}

/**
 * Maps an `asset_media` link + `public.media` record (or already-hydrated joined row)
 * into the canonical `/v1` AssetVersion DTO (100% snake_case).
 *
 * @param {Object} link
 * @param {Object|null} [media=null]
 * @returns {Object|null}
 */
export function toV1AssetVersionDto(link, media = null) {
  if (!link || typeof link !== "object") return null;

  const embeddedMedia =
    media && typeof media === "object"
      ? media
      : Array.isArray(link.media)
        ? link.media[0]
        : (link.media && typeof link.media === "object" ? link.media : null);

  const mediaSource = embeddedMedia
    ? embeddedMedia
    : {
        id: link.media_id ?? link.mediaId ?? link.id ?? null,
        url: link.url ?? null,
        status: link.status,
        media_type: link.media_type ?? link.mediaType,
        mime_type: link.mime_type ?? link.mimeType ?? null,
        width: link.width,
        height: link.height,
        aspect_ratio: link.aspect_ratio ?? link.ratio,
        metadata: isPlainObject(link.mediaMetadata) ? link.mediaMetadata : (isPlainObject(link.metadata) ? link.metadata : {}),
        create_time: link.create_time ?? link.created_at ?? null,
      };

  const mediaDto = toV1MediaDto(mediaSource);

  let linkMetadata = {};
  if (isPlainObject(link.linkMetadata)) {
    linkMetadata = { ...link.linkMetadata };
  } else if (isPlainObject(link.assetMediaMetadata)) {
    linkMetadata = { ...link.assetMediaMetadata };
  } else if (embeddedMedia && isPlainObject(link.metadata)) {
    linkMetadata = { ...link.metadata };
  } else if (!embeddedMedia && link.media_id !== undefined && isPlainObject(link.metadata) && link.mediaMetadata === undefined) {
    // Already-shaped AssetVersion DTO or pure link row
    const rawMeta = { ...link.metadata };
    delete rawMeta.width;
    delete rawMeta.height;
    delete rawMeta.aspect_ratio;
    delete rawMeta.duration_ms;
    delete rawMeta.fps;
    delete rawMeta.has_audio;
    delete rawMeta.codec;
    delete rawMeta.thumbnail_url;
    linkMetadata = rawMeta;
  }

  const rawVersionNum = link.version_number ?? link.versionNumber ?? null;
  const versionNumber = rawVersionNum !== null && Number.isFinite(Number(rawVersionNum))
    ? Number(rawVersionNum)
    : null;

  return {
    media_id: link.media_id ?? link.mediaId ?? embeddedMedia?.id ?? link.id ?? null,
    version_number: versionNumber,
    parent_media_id: link.parent_media_id ?? link.parentMediaId ?? null,
    role: link.role ?? link.mediaRole ?? "output",
    is_primary: link.is_primary === true || link.isPrimary === true,
    url: mediaDto?.url ?? null,
    status: mediaDto?.status ?? "processing",
    media_type: mediaDto?.media_type ?? "image",
    mime_type: mediaDto?.mime_type ?? null,
    width: mediaDto?.width ?? null,
    height: mediaDto?.height ?? null,
    aspect_ratio: mediaDto?.aspect_ratio ?? null,
    generation_config: embeddedMedia?.generation_config ?? link.generation_config ?? null,
    metadata: linkMetadata,
    created_at:
      link.workflow_media_created_at ??
      link.created_at ??
      embeddedMedia?.create_time ??
      embeddedMedia?.created_at ??
      link.create_time ??
      null,
  };
}

/**
 * Maps an asset container row + hydrated versions into the canonical `/v1` Asset DTO.
 * 100% `snake_case` ONLY — zero `workflow_id`, `workflow_type`, `display_name`,
 * `primaryMediaId`, `folderId`, or `is_favorited`.
 *
 * @param {Object} asset
 * @param {Object} [options]
 * @param {boolean} [options.includeVersions=true]
 * @param {Array<Object>|null} [options.versions=null]
 * @returns {Object|null}
 */
export function toV1AssetDto(asset, { includeVersions = true, versions = null } = {}) {
  if (!asset || typeof asset !== "object") return null;

  const rawVersions = Array.isArray(versions)
    ? versions
    : Array.isArray(asset.versions)
      ? asset.versions
      : [];

  const mappedVersions = rawVersions
    .map((entry) => toV1AssetVersionDto(entry))
    .filter(Boolean)
    .sort((a, b) => (a.version_number ?? 0) - (b.version_number ?? 0));

  const primaryVersion =
    mappedVersions.find((v) => v.is_primary === true) ||
    null;

  const primaryMediaId =
    primaryVersion?.media_id ??
    asset.primary_media_id ??
    asset.primaryMediaId ??
    null;

  const primaryMediaUrl =
    primaryVersion?.url ??
    (primaryMediaId
      ? (mappedVersions.find((v) => v.media_id === primaryMediaId)?.url ?? null)
      : null) ??
    asset.primary_media_url ??
    null;

  const versionCount =
    versions === null && !Array.isArray(asset.versions) && asset.version_count !== undefined
      ? Number(asset.version_count)
      : mappedVersions.length;

  return {
    id: asset.id ?? null,
    project_id: asset.project_id ?? null,
    folder_id: asset.folder_id ?? null,
    name: asset.display_name ?? asset.name ?? "Untitled Asset",
    source_type: normalizeSourceType(asset),
    source_asset_id: asset.source_asset_id ?? asset.sourceAssetId ?? null,
    favorited: Boolean(asset.favorited),
    primary_media_id: primaryMediaId,
    primary_media_url: primaryMediaUrl,
    version_count: versionCount,
    ...(includeVersions === true ? { versions: mappedVersions } : {}),
    metadata: isPlainObject(asset.metadata) ? { ...asset.metadata } : {},
    deleted_at: asset.deleted_at ?? null,
    created_at: asset.create_time || asset.created_at || null,
  };
}
