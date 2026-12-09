import { createLogger } from "#shared";

const authLogger = createLogger("asset_auth");

/**
 * AssetAuthorizationService
 * @owns System 4: Media & Storage — Assets
 * Dedicated security and ownership verification service for assets and media.
 */
export class AssetAuthorizationService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db - Repository map (db.assets, db.projects, db.media)
     */
    constructor({ db }) {
        this.db = db;
    }

    _assetRepo() {
        return this.db.assets || this.db.workflows;
    }

    /**
     * Verifies that a given user owns the project associated with a single asset.
     */
    async verifyAssetOwnership(assetId, userId, req = null) {
        if (!assetId) return false;

        const result = await this.verifyAssetOwnershipBulk([assetId], userId, req);
        return Boolean(result && result.length === 1);
    }

    /**
     * Bulk checks ownership for an array of asset IDs.
     * Returns array of owned asset IDs if all match, or null if any unauthorized.
     */
    async verifyAssetOwnershipBulk(assetIds = [], userId, _req = null) {
        const cleanIds = [
            ...new Set(
                (assetIds || [])
                    .map((id) => String(id || "").replace(/^(?:workflows|assets)\//, "").trim())
                    .filter(Boolean)
            ),
        ];
        if (!cleanIds.length) return [];

        const assetRepo = this._assetRepo();
        let data;
        try {
            data = await assetRepo.findOwnershipByIds(cleanIds);
        } catch (error) {
            authLogger.error({ event: "asset_auth.bulk_error", err: error.message }, "verifyAssetOwnershipBulk error");
            throw error;
        }

        const ownedIds = (data || [])
            .filter((asset) => asset.project?.user_id === userId)
            .map((asset) => asset.id);

        if (ownedIds.length !== cleanIds.length) {
            authLogger.warn(
                { event: "asset_auth.access_denied", userId, requestedIds: cleanIds, ownedIds },
                "Foreign-ownership access denied for assets"
            );
            return null;
        }

        return ownedIds;
    }

    /**
     * Verifies that a given user owns the media asset (or, as documented legacy
     * behavior, the asset container having the same ID).
     *
     * Fail-closed contract:
     * - owned by userId -> true
     * - owned by someone else, or the record has no owner -> false
     * - record does not exist -> false
     * - database failure -> throws (an infrastructure fault is never a "yes")
     */
    async verifyMediaOwnership(mediaId, userId, _req = null) {
        if (!mediaId) return false;

        let media;
        try {
            media = await this.db.media.findMediaOwnershipRecord(mediaId);
        } catch (mediaError) {
            authLogger.error(
                { event: "asset_auth.media_lookup_error", err: mediaError.message, userId, mediaId },
                "verifyMediaOwnership media lookup error"
            );
            throw mediaError;
        }

        if (media) {
            if (media.project?.user_id === userId) {
                return true;
            }
            authLogger.warn(
                { event: "asset_auth.media_access_denied", userId, mediaId, owner: media.project?.user_id ?? null },
                "Foreign or ownerless media access denied"
            );
            return false;
        }

        const assetRepo = this._assetRepo();
        let asset;
        try {
            asset = await assetRepo.findOwnershipById(mediaId);
        } catch (assetError) {
            authLogger.error(
                { event: "asset_auth.asset_lookup_error", err: assetError.message, userId, mediaId },
                "verifyMediaOwnership asset lookup error"
            );
            throw assetError;
        }

        if (asset) {
            if (asset.project?.user_id === userId) {
                return true;
            }
            authLogger.warn(
                { event: "asset_auth.asset_access_denied", userId, assetId: mediaId, owner: asset.project?.user_id ?? null },
                "Foreign or ownerless asset access denied"
            );
            return false;
        }

        authLogger.warn({ event: "asset_auth.media_missing", userId, mediaId }, "Media/asset not found; denying request (fail-closed)");
        return false;
    }
}

export default AssetAuthorizationService;
