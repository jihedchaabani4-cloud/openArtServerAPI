/**
 * Maps an asset container database row to a product asset DTO.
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
    metadata: asset.metadata && typeof asset.metadata === "object" ? asset.metadata : {},
    createdAt: asset.create_time || asset.created_at || null,
    updatedAt: asset.update_time || asset.updated_at || null,
  };
}
