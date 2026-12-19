/**
 * System 4: Media & Storage — Asset Media Repository (Internal)
 * Exclusive owner of `public.asset_media`.
 */
import { supabase, supabaseAdmin } from "./assetClient.js";
import { inferAssetMediaRole } from "./assetMediaRole.js";
import { MediaError } from "../../errors.js";
import { getMediaRepository } from "../../media/tools.js";
import { envConfig, createLogger } from "#shared";
import {
    isPlainObject,
    normalizeMediaRow,
    normalizeRelationRow,
    hydrateJoinedMediaRow,
    isMissingRpcError,
} from "./assetMediaRowNormalizers.js";
import {
    enableTestMemoryFallback,
    disableTestMemoryFallback,
    isTestMemoryEnabled,
    clearMemory,
    getMemoryStore,
    memoryLinkMedia,
    memoryAttachVersion,
    memorySetPrimaryMedia,
    memorySetPrimaryMediaIfNone,
    memoryClearPrimaryMedia,
    memoryGetPrimaryMedia,
    memoryFindVersionsByAsset,
    memoryFindLatestByAsset,
    memoryFindRelationByMedia,
    memoryFindMediaIdsByAsset,
    memoryFindByAssetIds,
    memoryFindRelationsByAssetIds,
    memoryFindMediaStatusesByAssetIds,
    memoryFindByMedia,
    memoryIsMediaLinkedToAsset,
    memoryUnlink,
    memoryCountAssetLinksForMedia,
    memoryRemoveMatchingLinks,
} from "./assetMediaMemoryStore.js";

const assetMediaRepositoryLogger = createLogger("asset_media_repository");

function safeGetMediaRepo() {
    try {
        return getMediaRepository();
    } catch {
        return null;
    }
}

export class AssetMediaRepository {
    static enableTestMemoryFallback() {
        enableTestMemoryFallback();
    }

    static disableTestMemoryFallback() {
        disableTestMemoryFallback();
    }

    static get useMemoryFallback() {
        return isTestMemoryEnabled();
    }

    static set useMemoryFallback(val) {
        if (val) {
            enableTestMemoryFallback();
        } else {
            disableTestMemoryFallback();
        }
    }

    static clearMemory() {
        clearMemory();
    }

    static getMemoryStore() {
        return getMemoryStore();
    }

    constructor() {
        this.tableName = "asset_media";
    }

    _isMemoryMode() {
        if (!envConfig.isTest) {
            return false;
        }
        if (Object.prototype.hasOwnProperty.call(this, "client")) {
            return false;
        }
        return Boolean(isTestMemoryEnabled());
    }

    client() {
        return supabaseAdmin || supabase;
    }

    _getClientOrThrow() {
        const client = this.client();
        if (!client || typeof client.from !== "function") {
            throw new MediaError(
                "MEDIA_CONFIG_ERROR",
                "AssetMediaRepository: Database client is not wired (production requires a valid database client)",
                { statusCode: 500 }
            );
        }
        return client;
    }

    /**
     * Link one media row to one asset container in `public.asset_media`.
     * Repository owns only persistence; services own authorization and project checks.
     */
    async linkMedia({
        assetId,
        asset_id,
        workflowId,
        workflow_id,
        mediaId,
        media_id,
        role,
        stepId,
        step_id,
        sourceType,
        source_type,
        workflowType,
        workflow_type,
        parentMediaId = null,
        parent_media_id = null,
        versionNumber,
        version_number,
        is_primary,
        isPrimary,
        metadata,
    }) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedAssetId || !resolvedMediaId) return null;

        const resolvedRole = inferAssetMediaRole({
            role,
            stepId,
            step_id,
            sourceType,
            source_type,
            workflowType,
            workflow_type,
        });
        const resolvedParentMediaId = parentMediaId || parent_media_id || null;
        const explicitVersion = versionNumber ?? version_number;
        const hasExplicitPrimary = is_primary !== undefined || isPrimary !== undefined;
        const resolvedIsPrimary = Boolean(is_primary ?? isPrimary ?? false);
        const hasExplicitMetadata = isPlainObject(metadata);
        const resolvedMetadata = hasExplicitMetadata ? metadata : {};

        if (this._isMemoryMode()) {
            return memoryLinkMedia({
                assetId: resolvedAssetId,
                mediaId: resolvedMediaId,
                role: resolvedRole,
                parentMediaId: resolvedParentMediaId,
                explicitVersion,
                hasExplicitPrimary,
                isPrimary: resolvedIsPrimary,
                hasExplicitMetadata,
                metadata: resolvedMetadata,
            });
        }

        const client = this._getClientOrThrow();

        if (typeof client.rpc === "function" && explicitVersion === undefined) {
            const { data: rpcData, error: rpcErr } = await client.rpc("attach_asset_media", {
                p_asset_id: resolvedAssetId,
                p_media_id: resolvedMediaId,
                p_role: resolvedRole,
                p_parent_media_id: resolvedParentMediaId,
                p_set_primary: hasExplicitPrimary ? resolvedIsPrimary : false,
                p_metadata: resolvedMetadata,
            });

            if (!rpcErr && rpcData) {
                if (rpcData.is_existing && hasExplicitPrimary && resolvedIsPrimary && !rpcData.is_primary) {
                    await this.setPrimaryMedia({ assetId: resolvedAssetId, mediaId: resolvedMediaId });
                    return normalizeRelationRow({ ...rpcData, is_primary: true });
                }
                return normalizeRelationRow(rpcData);
            }
            if (rpcErr && !isMissingRpcError(rpcErr, "attach_asset_media")) {
                throw rpcErr;
            }
        }

        const fallbackVersionNumber = Number.isInteger(explicitVersion) && explicitVersion >= 1 ? explicitVersion : 1;

        if (resolvedIsPrimary) {
            await client
                .from(this.tableName)
                .update({ is_primary: false })
                .eq("asset_id", resolvedAssetId)
                .eq("is_primary", true)
                .neq("media_id", resolvedMediaId);
        }

        if (!hasExplicitPrimary) {
            const upsertQuery = client
                .from(this.tableName)
                .upsert(
                    {
                        asset_id: resolvedAssetId,
                        media_id: resolvedMediaId,
                        version_number: fallbackVersionNumber,
                        parent_media_id: resolvedParentMediaId,
                        role: resolvedRole,
                        is_primary: false,
                        metadata: resolvedMetadata,
                    },
                    { onConflict: "asset_id,media_id", ignoreDuplicates: true }
                )
                .select();

            const { data, error } =
                typeof upsertQuery.maybeSingle === "function"
                    ? await upsertQuery.maybeSingle()
                    : await upsertQuery;
            if (error) throw error;

            const inserted = Array.isArray(data) ? data[0] : data;
            if (inserted) return normalizeRelationRow(inserted);

            const { data: existing, error: fetchErr } = await client
                .from(this.tableName)
                .select("*")
                .eq("asset_id", resolvedAssetId)
                .eq("media_id", resolvedMediaId)
                .maybeSingle();
            if (fetchErr) throw fetchErr;
            return normalizeRelationRow(
                existing || {
                    asset_id: resolvedAssetId,
                    media_id: resolvedMediaId,
                    version_number: fallbackVersionNumber,
                    parent_media_id: resolvedParentMediaId,
                    role: resolvedRole,
                }
            );
        }

        const { data, error } = await client
            .from(this.tableName)
            .upsert(
                {
                    asset_id: resolvedAssetId,
                    media_id: resolvedMediaId,
                    version_number: fallbackVersionNumber,
                    parent_media_id: resolvedParentMediaId,
                    role: resolvedRole,
                    is_primary: resolvedIsPrimary,
                    metadata: resolvedMetadata,
                },
                { onConflict: "asset_id,media_id" }
            )
            .select()
            .single();
        if (error) throw error;
        return normalizeRelationRow(data);
    }

    /**
     * Atomically attach a versioned media row to an asset container via `attach_asset_media` RPC.
     * Increments `version_number`, records `parent_media_id`, and optionally swaps `is_primary = true`.
     */
    async attachVersion({
        assetId,
        asset_id,
        workflowId,
        workflow_id,
        mediaId,
        media_id,
        role = "output",
        parentMediaId = null,
        parent_media_id = null,
        setPrimary,
        set_primary,
        autoPrimary,
        metadata = {},
    } = {}) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedAssetId || !resolvedMediaId) return null;

        const resolvedRole = inferAssetMediaRole({ role });
        const resolvedParentMediaId = parentMediaId || parent_media_id || null;
        const resolvedSetPrimary =
            setPrimary !== undefined
                ? Boolean(setPrimary)
                : set_primary !== undefined
                    ? Boolean(set_primary)
                    : autoPrimary !== undefined && autoPrimary !== null
                        ? Boolean(autoPrimary)
                        : true;
        const resolvedMetadata = isPlainObject(metadata) ? metadata : {};

        if (this._isMemoryMode()) {
            return memoryAttachVersion({
                assetId: resolvedAssetId,
                mediaId: resolvedMediaId,
                role: resolvedRole,
                parentMediaId: resolvedParentMediaId,
                setPrimary: resolvedSetPrimary,
                metadata: resolvedMetadata,
            });
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic media attach RPC 'attach_asset_media' is unavailable");
            unavailableErr.code = "ATTACH_RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data, error } = await client.rpc("attach_asset_media", {
            p_asset_id: resolvedAssetId,
            p_media_id: resolvedMediaId,
            p_role: resolvedRole,
            p_parent_media_id: resolvedParentMediaId,
            p_set_primary: resolvedSetPrimary,
            p_metadata: resolvedMetadata,
        });

        if (!error && data) {
            return normalizeRelationRow(data);
        }

        if (error) {
            if (isMissingRpcError(error, "attach_asset_media")) {
                const unavailableErr = new Error("Atomic media attach RPC 'attach_asset_media' is unavailable");
                unavailableErr.code = "ATTACH_RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            throw error;
        }

        return normalizeRelationRow({
            asset_id: resolvedAssetId,
            media_id: resolvedMediaId,
            role: resolvedRole,
            parent_media_id: resolvedParentMediaId,
            is_primary: resolvedSetPrimary,
            metadata: resolvedMetadata,
        });
    }

    async attachMedia(params = {}) {
        return this.attachVersion({ autoPrimary: true, ...params });
    }

    async attachReferenceMedia(params = {}) {
        return this.attachVersion(params);
    }

    async setPrimaryMedia({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id }) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedAssetId || !resolvedMediaId) return null;

        if (this._isMemoryMode()) {
            return memorySetPrimaryMedia(resolvedAssetId, resolvedMediaId);
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic primary media switch RPC 'set_asset_primary_media' is unavailable");
            unavailableErr.code = "RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data: rpcData, error: rpcErr } = await client.rpc("set_asset_primary_media", {
            p_asset_id: resolvedAssetId,
            p_media_id: resolvedMediaId,
        });
        if (!rpcErr && rpcData) {
            return normalizeRelationRow({
                ...rpcData,
                asset_id: rpcData.asset_id || resolvedAssetId,
                media_id: rpcData.media_id || resolvedMediaId,
                is_primary: true,
            });
        }
        if (rpcErr) {
            const isMissingFunction =
                isMissingRpcError(rpcErr, "set_asset_primary_media") ||
                rpcErr.message?.includes("function") ||
                rpcErr.message?.includes("does not exist");
            if (isMissingFunction) {
                const unavailableErr = new Error("Atomic primary media switch RPC 'set_asset_primary_media' is unavailable");
                unavailableErr.code = "RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            throw rpcErr;
        }
        return normalizeRelationRow({ asset_id: resolvedAssetId, media_id: resolvedMediaId, is_primary: true });
    }

    async setPrimaryMediaIfNone({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id }) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedAssetId || !resolvedMediaId) return false;

        if (this._isMemoryMode()) {
            return memorySetPrimaryMediaIfNone(resolvedAssetId, resolvedMediaId);
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc === "function") {
            try {
                const { data: rpcData, error: rpcErr } = await client.rpc("set_asset_primary_media_if_none", {
                    p_asset_id: resolvedAssetId,
                    p_media_id: resolvedMediaId,
                });
                if (!rpcErr && rpcData) {
                    return Boolean(rpcData.is_primary ?? rpcData.established);
                }
            } catch (_) {}
        }

        const existingPrimary = await this.getPrimaryMedia(resolvedAssetId);
        if (existingPrimary) return false;

        try {
            const { data, error } = await client
                .from(this.tableName)
                .update({ is_primary: true })
                .eq("asset_id", resolvedAssetId)
                .eq("media_id", resolvedMediaId)
                .select()
                .maybeSingle();

            if (error) {
                if (error.code === "23505") return false;
                throw error;
            }
            return Boolean(data);
        } catch (err) {
            if (err.code === "23505" || err.message?.includes("idx_asset_media_single_primary")) {
                return false;
            }
            throw err;
        }
    }

    async clearPrimaryMedia({ assetId, asset_id, workflowId, workflow_id }) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        if (!resolvedAssetId) return;

        if (this._isMemoryMode()) {
            memoryClearPrimaryMedia(resolvedAssetId);
            return;
        }

        const { error } = await this._getClientOrThrow()
            .from(this.tableName)
            .update({ is_primary: false })
            .eq("asset_id", resolvedAssetId)
            .eq("is_primary", true);

        if (error) throw error;
    }

    async getPrimaryMedia(assetId) {
        if (!assetId) return null;
        if (this._isMemoryMode()) {
            return memoryGetPrimaryMedia(assetId);
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                id,
                asset_id,
                media_id,
                version_number,
                parent_media_id,
                role,
                is_primary,
                metadata,
                created_at,
                media:media_id (*)
            `)
            .eq("asset_id", assetId)
            .eq("is_primary", true)
            .limit(1)
            .maybeSingle();

        if (error) throw error;
        if (!data) return null;
        return hydrateJoinedMediaRow({ ...data, is_primary: true });
    }

    async findVersionsByAsset(assetId) {
        if (!assetId) return [];
        if (this._isMemoryMode()) {
            return memoryFindVersionsByAsset(assetId);
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                id,
                asset_id,
                media_id,
                version_number,
                parent_media_id,
                role,
                is_primary,
                metadata,
                created_at,
                media:media_id (*)
            `)
            .eq("asset_id", assetId)
            .order("version_number", { ascending: true });
        if (error) throw error;
        return (data || []).map((row) => hydrateJoinedMediaRow(row));
    }

    async findByAsset(assetId) {
        return this.findVersionsByAsset(assetId);
    }

    async findLatestByAsset(assetId) {
        if (!assetId) return null;

        if (this._isMemoryMode()) {
            return memoryFindLatestByAsset(assetId);
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                asset_id,
                media_id,
                version_number,
                parent_media_id,
                role,
                is_primary,
                metadata,
                created_at,
                asset:asset_id (
                    id,
                    display_name,
                    source_type,
                    source_asset_id
                ),
                media:media_id (*)
            `)
            .eq("asset_id", assetId)
            .order("version_number", { ascending: false });

        if (error) throw error;

        for (const row of data || []) {
            const media = Array.isArray(row.media) ? row.media[0] : row.media;
            if (media && media.url) {
                const resolvedAssetId = row.asset_id || row.workflow_id || assetId;
                const asset = Array.isArray(row.asset)
                    ? row.asset[0]
                    : (row.asset || (Array.isArray(row.workflow) ? row.workflow[0] : row.workflow));
                const compatWorkflow = asset
                    ? {
                        ...asset,
                        workflow_type: asset.workflow_type || (asset.source_type ? String(asset.source_type).toUpperCase() : null),
                    }
                    : (media.workflow || null);
                return {
                    ...hydrateJoinedMediaRow({ ...row, asset_id: resolvedAssetId, media }),
                    asset: asset || null,
                    workflow: compatWorkflow,
                };
            }
        }
        return null;
    }

    async findMediaByIdOrAsset(id, mediaRepo = null) {
        if (!id || typeof id !== "string") return null;

        if (mediaRepo && typeof mediaRepo.findById === "function") {
            const byId = await mediaRepo.findById(id).catch(() => null);
            if (byId && byId.url != null) {
                return normalizeMediaRow(byId);
            }
        } else if (!this._isMemoryMode()) {
            if (Object.prototype.hasOwnProperty.call(this, "client")) {
                const { data: byId, error: byIdErr } = await this._getClientOrThrow()
                    .from("media")
                    .select("*")
                    .eq("id", id)
                    .not("url", "is", null)
                    .limit(1)
                    .maybeSingle();
                if (!byIdErr && byId) {
                    return normalizeMediaRow(byId);
                }
            } else {
                const activeMediaRepo = safeGetMediaRepo();
                if (typeof activeMediaRepo?.findById === "function") {
                    const byId = await activeMediaRepo.findById(id).catch(() => null);
                    if (byId && byId.url != null) {
                        return normalizeMediaRow(byId);
                    }
                }
            }
        }

        try {
            return await this.findLatestByAsset(id);
        } catch (error) {
            assetMediaRepositoryLogger.warn(
                { mediaOrAssetId: id, message: error.message },
                "findMediaByIdOrAsset failed"
            );
            return null;
        }
    }

    async findWithContext(mediaId, mediaRepo = null) {
        if (!mediaId) return null;

        let media = null;
        if (mediaRepo && typeof mediaRepo.findById === "function") {
            media = await mediaRepo.findById(mediaId);
        } else if (!this._isMemoryMode()) {
            if (Object.prototype.hasOwnProperty.call(this, "client")) {
                const { data, error } = await this._getClientOrThrow()
                    .from("media")
                    .select("*")
                    .eq("id", mediaId)
                    .maybeSingle();
                if (error) throw error;
                media = data;
            } else {
                const activeMediaRepo = safeGetMediaRepo();
                if (typeof activeMediaRepo?.findById === "function") {
                    media = await activeMediaRepo.findById(mediaId);
                } else {
                    const { data, error } = await this._getClientOrThrow()
                        .from("media")
                        .select("*")
                        .eq("id", mediaId)
                        .maybeSingle();
                    if (error) throw error;
                    media = data;
                }
            }
        }

        if (!media) return null;

        let relRow = null;
        if (this._isMemoryMode()) {
            relRow = memoryFindRelationByMedia(mediaId);
        } else {
            const { data } = await this._getClientOrThrow()
                .from(this.tableName)
                .select(`
                    asset_id,
                    version_number,
                    parent_media_id,
                    role,
                    is_primary,
                    asset:asset_id (
                        id, display_name, source_type, source_asset_id
                    )
                `)
                .eq("media_id", mediaId)
                .order("created_at", { ascending: true })
                .limit(1)
                .maybeSingle();
            relRow = data || null;
        }

        const rawAsset = Array.isArray(relRow?.asset)
            ? relRow.asset[0]
            : (relRow?.asset || (Array.isArray(relRow?.workflow) ? relRow.workflow[0] : relRow?.workflow));
        const resolvedAssetId = relRow?.asset_id || relRow?.workflow_id || null;
        const compatWorkflow = rawAsset
            ? {
                ...rawAsset,
                workflow_type: rawAsset.workflow_type || (rawAsset.source_type ? String(rawAsset.source_type).toUpperCase() : null),
            }
            : null;
        return {
            ...normalizeMediaRow(media),
            asset_id: resolvedAssetId,
            workflow_id: resolvedAssetId,
            version_number: relRow?.version_number ?? null,
            parent_media_id: relRow?.parent_media_id ?? null,
            role: relRow?.role || null,
            asset: rawAsset || null,
            workflow: compatWorkflow,
        };
    }

    /**
     * Atomically marks all pending and processing media records linked to `assetId` as failed.
     * Guaranteed to NEVER overwrite records in terminal statuses ('completed', 'failed', 'success').
     */
    async failPendingMediaByAsset(assetId, errorMessage = null, mediaRepo = null) {
        if (!assetId) return [];

        let mediaIds = [];
        if (this._isMemoryMode()) {
            mediaIds = memoryFindMediaIdsByAsset(assetId);
        } else {
            const { data: links, error: linkErr } = await this._getClientOrThrow()
                .from(this.tableName)
                .select("media_id")
                .eq("asset_id", assetId);
            if (linkErr) throw linkErr;
            mediaIds = [...new Set((links || []).map((row) => row.media_id).filter(Boolean))];
        }

        if (mediaIds.length === 0) return [];

        const resolvedErrorMessage = errorMessage || "Generation failed";
        const activeMediaRepo =
            mediaRepo ||
            (!this._isMemoryMode() && !Object.prototype.hasOwnProperty.call(this, "client")
                ? safeGetMediaRepo()
                : null);

        if (typeof activeMediaRepo?.failPendingMediaByIds === "function") {
            return activeMediaRepo.failPendingMediaByIds(mediaIds, resolvedErrorMessage);
        }

        if (activeMediaRepo && typeof activeMediaRepo.failMediaIfNotSuccess === "function") {
            const updated = [];
            for (const id of mediaIds) {
                const row = await activeMediaRepo.failMediaIfNotSuccess(id, resolvedErrorMessage);
                if (row) updated.push(row);
            }
            return updated;
        }

        if (this._isMemoryMode()) {
            return [];
        }

        const { data, error } = await this._getClientOrThrow()
            .from("media")
            .update({
                status: "failed",
                error_message: resolvedErrorMessage,
            })
            .in("id", mediaIds)
            .in("status", ["processing", "pending"])
            .select();
        if (error) throw error;
        return (data || []).map(normalizeMediaRow);
    }

    async findByAssetIds(assetIds = []) {
        const ids = Array.isArray(assetIds) ? [...new Set(assetIds.filter(Boolean))] : [];
        if (ids.length === 0) return [];
        if (this._isMemoryMode()) {
            return memoryFindByAssetIds(ids);
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                id,
                asset_id,
                media_id,
                version_number,
                parent_media_id,
                role,
                is_primary,
                metadata,
                created_at,
                media:media_id (
                    id,
                    step_id,
                    url,
                    media_type,
                    mime_type,
                    file_size,
                    metadata,
                    status,
                    error_message,
                    create_time,
                    generation_config
                )
            `)
            .in("asset_id", ids)
            .order("version_number", { ascending: true });
        if (error) throw error;
        return (data || [])
            .map((row) => {
                const media = Array.isArray(row.media) ? row.media[0] : row.media;
                if (!media) return null;
                return hydrateJoinedMediaRow({ ...row, media }, { includeMediaIdCamel: true });
            })
            .filter(Boolean);
    }

    async findRelationsByAssetIds(assetIds = []) {
        const ids = Array.isArray(assetIds) ? [...new Set(assetIds.filter(Boolean))] : [];
        if (ids.length === 0) return [];
        if (this._isMemoryMode()) {
            return memoryFindRelationsByAssetIds(ids);
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("id, asset_id, media_id, version_number, parent_media_id, role, is_primary, metadata, created_at")
            .in("asset_id", ids)
            .order("version_number", { ascending: true });
        if (error) throw error;
        return (data || []).map(normalizeRelationRow);
    }

    /**
     * Batch-fetches lightweight media status records grouped by asset ID in a single query.
     */
    async findMediaStatusesByAssetIds(assetIds = []) {
        const ids = Array.isArray(assetIds) ? [...new Set(assetIds.filter(Boolean))] : [];
        const grouped = new Map(ids.map((id) => [id, []]));
        if (ids.length === 0) return grouped;

        if (this._isMemoryMode()) {
            return memoryFindMediaStatusesByAssetIds(ids, grouped);
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("asset_id, media_id, media:media_id (id, status, url)")
            .in("asset_id", ids);
        if (error) throw error;

        const seenByAsset = new Map();
        for (const row of data || []) {
            const media = Array.isArray(row.media) ? row.media[0] : row.media;
            if (!media) continue;
            const resolvedAssetId = row.asset_id || row.workflow_id;
            const mediaId = media.id || row.media_id;
            if (!resolvedAssetId || !mediaId) continue;

            if (!grouped.has(resolvedAssetId)) grouped.set(resolvedAssetId, []);
            let seen = seenByAsset.get(resolvedAssetId);
            if (!seen) {
                seen = new Set();
                seenByAsset.set(resolvedAssetId, seen);
            }
            if (seen.has(mediaId)) continue;
            seen.add(mediaId);

            grouped.get(resolvedAssetId).push({
                id: mediaId,
                status: media.status ?? null,
                url: media.url ?? null,
            });
        }

        return grouped;
    }

    async findByMedia(mediaId) {
        if (!mediaId) return [];
        if (this._isMemoryMode()) {
            return memoryFindByMedia(mediaId);
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("id, asset_id, media_id, version_number, parent_media_id, role, is_primary, metadata, created_at")
            .eq("media_id", mediaId)
            .order("created_at", { ascending: true });
        if (error) throw error;
        return (data || []).map(normalizeRelationRow);
    }

    async isMediaLinkedToAsset({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id }) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedAssetId || !resolvedMediaId) return false;
        if (this._isMemoryMode()) {
            return memoryIsMediaLinkedToAsset(resolvedAssetId, resolvedMediaId);
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("asset_id")
            .eq("asset_id", resolvedAssetId)
            .eq("media_id", resolvedMediaId)
            .limit(1);
        if (error) throw error;
        return (data || []).length > 0;
    }

    async unlink({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id, role = null } = {}) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedAssetId && !resolvedMediaId) return;

        const normalizedRole = role ? inferAssetMediaRole({ role }) : null;

        if (this._isMemoryMode()) {
            memoryUnlink({ assetId: resolvedAssetId, mediaId: resolvedMediaId, normalizedRole });
            return;
        }

        let query = this._getClientOrThrow().from(this.tableName).delete();
        if (resolvedAssetId) query = query.eq("asset_id", resolvedAssetId);
        if (resolvedMediaId) query = query.eq("media_id", resolvedMediaId);
        if (normalizedRole) query = query.eq("role", normalizedRole);

        const { error } = await query;
        if (error) throw error;
    }

    async unlinkByAsset(assetId) {
        if (!assetId) return;
        return this.unlink({ assetId });
    }

    async unlinkByMedia(mediaId) {
        if (!mediaId) return;
        return this.unlink({ mediaId });
    }

    async _countSiblingRepoLinks(repo, mediaId) {
        if (!repo || !mediaId) return 0;
        if (typeof repo.countLinksForMedia === "function") {
            return Number(await repo.countLinksForMedia(mediaId)) || 0;
        }
        if (typeof repo.findByMedia === "function") {
            const rows = await repo.findByMedia(mediaId);
            return Array.isArray(rows) ? rows.length : 0;
        }
        return 0;
    }

    async _countSiblingTableLinks(client, tableName, mediaId) {
        const { count, error } = await client
            .from(tableName)
            .select("media_id", { count: "exact", head: true })
            .eq("media_id", mediaId);
        if (error) {
            if (error.code === "42P01" || String(error.message || "").includes("does not exist")) {
                return 0;
            }
            throw error;
        }
        return Number(count || 0);
    }

    async countLinksForMedia(
        mediaId,
        { assetOnly = false, workflowOnly = false, characterMediaRepo = null, elementMediaRepo = null } = {}
    ) {
        if (!mediaId) return 0;
        const onlySelfTable = Boolean(assetOnly || workflowOnly);
        if (this._isMemoryMode()) {
            let total = memoryCountAssetLinksForMedia(mediaId);
            if (!onlySelfTable) {
                total += await this._countSiblingRepoLinks(characterMediaRepo, mediaId);
                total += await this._countSiblingRepoLinks(elementMediaRepo, mediaId);
            }
            return total;
        }
        const client = this._getClientOrThrow();
        const { count, error } = await client
            .from(this.tableName)
            .select("media_id", { count: "exact", head: true })
            .eq("media_id", mediaId);
        if (error) throw error;
        let total = Number(count || 0);

        if (!onlySelfTable) {
            const [charCount, elemCount] = await Promise.all([
                characterMediaRepo
                    ? this._countSiblingRepoLinks(characterMediaRepo, mediaId)
                    : this._countSiblingTableLinks(client, "character_media", mediaId),
                elementMediaRepo
                    ? this._countSiblingRepoLinks(elementMediaRepo, mediaId)
                    : this._countSiblingTableLinks(client, "element_media", mediaId),
            ]);
            total += charCount + elemCount;
        }

        return total;
    }

    /**
     * Atomically unlink an `asset_media` relation and evaluate/reap orphan media in a single transaction
     * across ALL 3 junction tables (`asset_media`, `character_media`, `element_media`).
     */
    async unlinkAndReapOrphan({
        assetId,
        asset_id,
        workflowId,
        workflow_id,
        mediaId,
        media_id,
        role = null,
        characterMediaRepo = null,
        elementMediaRepo = null,
    } = {}) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedAssetId || !resolvedMediaId) {
            return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: 0, reason: "missing_ids" };
        }

        const normalizedRole = role ? inferAssetMediaRole({ role }) : null;

        if (this._isMemoryMode()) {
            const { matchedCount, wasPrimary } = memoryRemoveMatchingLinks({
                assetId: resolvedAssetId,
                mediaId: resolvedMediaId,
                normalizedRole,
            });

            if (matchedCount === 0) {
                const currentRemaining = await this.countLinksForMedia(resolvedMediaId, {
                    characterMediaRepo,
                    elementMediaRepo,
                });
                return {
                    unlinked: false,
                    is_orphan: false,
                    storage_url: null,
                    remaining_links: currentRemaining,
                    reason: "relation_not_found",
                };
            }

            const remaining = await this.countLinksForMedia(resolvedMediaId, {
                characterMediaRepo,
                elementMediaRepo,
            });

            return {
                unlinked: true,
                is_orphan: remaining === 0,
                storage_url: null,
                remaining_links: remaining,
                was_primary: wasPrimary,
            };
        }

        const client = this._getClientOrThrow();

        if (typeof client.rpc === "function") {
            const { data, error } = await client.rpc("unlink_asset_media_and_reap_orphan", {
                p_asset_id: resolvedAssetId,
                p_media_id: resolvedMediaId,
                p_role: normalizedRole,
            });
            if (!error && data) {
                return {
                    unlinked: Boolean(data.unlinked),
                    is_orphan: Boolean(data.is_orphan),
                    storage_url: data.storage_url || null,
                    remaining_links: Number(data.remaining_links || 0),
                    was_primary: Boolean(data.was_primary),
                };
            }
            if (error) {
                if (isMissingRpcError(error, "unlink_asset_media_and_reap_orphan")) {
                    const unavailableErr = new Error("Atomic media unlink RPC 'unlink_asset_media_and_reap_orphan' is unavailable");
                    unavailableErr.code = "RPC_UNAVAILABLE";
                    unavailableErr.statusCode = 503;
                    throw unavailableErr;
                }
                throw error;
            }
        }

        const unavailableErr = new Error("Atomic media unlink RPC 'unlink_asset_media_and_reap_orphan' is unavailable");
        unavailableErr.code = "RPC_UNAVAILABLE";
        unavailableErr.statusCode = 503;
        throw unavailableErr;
    }

    /**
     * Unlinks a media record from `asset_media` (when `assetId` is provided) and deletes
     * the `public.media` row ONLY when zero links remain across ALL 3 junction tables
     * (`asset_media`, `character_media`, `element_media`).
     */
    async deleteByIdAndAsset(mediaId, assetId = null, options = {}) {
        if (!mediaId) {
            return { deleted: false, unlinked: false, remainingLinks: 0, storageUrl: null };
        }

        const opts =
            options && typeof options === "object" && (typeof options.reapIfOrphan === "function" || typeof options.deleteById === "function")
                ? { mediaRepo: options }
                : (options || {});
        const { mediaRepo = null, characterMediaRepo = null, elementMediaRepo = null } = opts;

        const activeMediaRepo =
            mediaRepo ||
            (!this._isMemoryMode() && !Object.prototype.hasOwnProperty.call(this, "client")
                ? safeGetMediaRepo()
                : null);

        if (assetId) {
            try {
                const reap = await this.unlinkAndReapOrphan({
                    assetId,
                    mediaId,
                    characterMediaRepo,
                    elementMediaRepo,
                });
                const isOrphan = Boolean(reap?.is_orphan);
                if (this._isMemoryMode() && isOrphan && typeof activeMediaRepo?.deleteById === "function") {
                    await activeMediaRepo.deleteById(mediaId);
                }
                return {
                    deleted: isOrphan,
                    unlinked: Boolean(reap?.unlinked),
                    remainingLinks: Number(reap?.remaining_links || 0),
                    storageUrl: reap?.storage_url || null,
                };
            } catch (err) {
                if (err?.code !== "RPC_UNAVAILABLE" && err?.statusCode !== 503) {
                    throw err;
                }
            }

            await this.unlink({ assetId, mediaId });
            const remainingLinks = await this.countLinksForMedia(mediaId, {
                characterMediaRepo,
                elementMediaRepo,
            });
            if (remainingLinks > 0) {
                return { deleted: false, unlinked: true, remainingLinks };
            }

            if (typeof activeMediaRepo?.reapIfOrphan === "function") {
                const res = await activeMediaRepo.reapIfOrphan(mediaId);
                return {
                    deleted: Boolean(res?.deleted),
                    unlinked: true,
                    remainingLinks: Number(res?.remainingLinks ?? 0),
                    storageUrl: res?.storageUrl || null,
                };
            }
            if (typeof activeMediaRepo?.deleteById === "function") {
                await activeMediaRepo.deleteById(mediaId);
                return { deleted: true, unlinked: true, remainingLinks: 0 };
            }
            if (!this._isMemoryMode()) {
                const { error } = await this._getClientOrThrow().from("media").delete().eq("id", mediaId);
                if (error) throw error;
            }
            return { deleted: true, unlinked: true, remainingLinks: 0 };
        }

        if (this._isMemoryMode()) {
            const remainingLinks = await this.countLinksForMedia(mediaId, {
                characterMediaRepo,
                elementMediaRepo,
            });
            if (remainingLinks > 0) {
                return { deleted: false, unlinked: false, remainingLinks };
            }
            if (typeof activeMediaRepo?.deleteById === "function") {
                await activeMediaRepo.deleteById(mediaId);
            }
            return { deleted: true, unlinked: false, remainingLinks: 0 };
        }

        if (typeof activeMediaRepo?.reapIfOrphan === "function") {
            const res = await activeMediaRepo.reapIfOrphan(mediaId);
            return {
                deleted: Boolean(res?.deleted),
                unlinked: false,
                remainingLinks: Number(res?.remainingLinks ?? 0),
                storageUrl: res?.storageUrl || null,
            };
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc === "function") {
            const { data, error } = await client.rpc("reap_media_if_orphan", { p_media_id: mediaId });
            if (!error && data) {
                return {
                    deleted: data.is_orphan === true,
                    unlinked: false,
                    remainingLinks: Number(data.remaining_links || 0),
                    storageUrl: data.storage_url || null,
                };
            }
            if (error && !isMissingRpcError(error, "reap_media_if_orphan")) {
                throw error;
            }
        }

        const remainingLinks = await this.countLinksForMedia(mediaId, {
            characterMediaRepo,
            elementMediaRepo,
        });
        if (remainingLinks > 0) {
            return { deleted: false, unlinked: false, remainingLinks };
        }

        const { error } = await client.from("media").delete().eq("id", mediaId);
        if (error) throw error;
        return { deleted: true, unlinked: false, remainingLinks: 0 };
    }
}
