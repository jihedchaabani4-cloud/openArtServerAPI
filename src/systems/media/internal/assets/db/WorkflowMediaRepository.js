import { randomUUID } from "node:crypto";
import { supabase, supabaseAdmin } from "../../core/db/mediaClient.js";
import { inferAssetMediaRole } from "./workflowMediaRole.js";
import { MediaError } from "../../errors.js";
import { envConfig } from "#shared";

const memoryAssetMedia = [];

function isPlainObject(val) {
    return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function normalizeRelationRow(row) {
    if (!row || typeof row !== "object") return row;
    const resolvedAssetId = row.asset_id || row.workflow_id || null;
    const meta = isPlainObject(row.metadata) ? row.metadata : {};
    return {
        ...row,
        asset_id: resolvedAssetId,
        workflow_id: resolvedAssetId,
        version_number: row.version_number ?? null,
        parent_media_id: row.parent_media_id ?? null,
        is_primary: Boolean(row.is_primary),
        metadata: meta,
    };
}

function hydrateJoinedMediaRow(row, { includeMediaIdCamel = false } = {}) {
    const media = Array.isArray(row.media) ? row.media[0] : (row.media || null);
    const mediaMeta = isPlainObject(media?.metadata) ? media.metadata : {};
    const linkMeta = isPlainObject(row.metadata) ? row.metadata : {};
    const mergedMeta = Object.keys(linkMeta).length > 0 ? { ...mediaMeta, ...linkMeta } : mediaMeta;
    const resolvedAssetId = row.asset_id || row.workflow_id || null;
    const resolvedMediaId = media?.id || row.media_id || null;

    return {
        ...(media || {}),
        width: media?.width !== undefined ? media.width : (mediaMeta.width ?? null),
        height: media?.height !== undefined ? media.height : (mediaMeta.height ?? null),
        ...(media?.duration_ms === undefined && mediaMeta.duration_ms !== undefined ? { duration_ms: mediaMeta.duration_ms } : {}),
        ...(media?.fps === undefined && mediaMeta.fps !== undefined ? { fps: mediaMeta.fps } : {}),
        ...(media?.has_audio === undefined && mediaMeta.has_audio !== undefined ? { has_audio: mediaMeta.has_audio } : {}),
        ...(media?.codec === undefined && mediaMeta.codec !== undefined ? { codec: mediaMeta.codec } : {}),
        ...(media?.thumbnail_url === undefined && mediaMeta.thumbnail_url !== undefined ? { thumbnail_url: mediaMeta.thumbnail_url } : {}),
        mediaMetadata: mediaMeta,
        linkMetadata: linkMeta,
        assetMediaMetadata: linkMeta,
        metadata: mergedMeta,
        id: resolvedMediaId,
        ...(row.id !== undefined ? { link_id: row.id } : {}),
        media_id: row.media_id,
        ...(includeMediaIdCamel ? { mediaId: row.media_id } : {}),
        asset_id: resolvedAssetId,
        assetId: resolvedAssetId,
        workflow_id: resolvedAssetId,
        workflowId: resolvedAssetId,
        version_number: row.version_number ?? null,
        versionNumber: row.version_number ?? null,
        parent_media_id: row.parent_media_id ?? null,
        parentMediaId: row.parent_media_id ?? null,
        role: row.role,
        mediaRole: row.role,
        is_primary: Boolean(row.is_primary),
        isPrimary: Boolean(row.is_primary),
        created_at: row.created_at ?? null,
        workflow_media_created_at: row.created_at ?? null,
    };
}

function isMissingRpcError(error, rpcName) {
    if (!error) return false;
    if (error.code === "42883" || error.code === "PGRST202") return true;
    const msg = typeof error.message === "string" ? error.message : "";
    return msg.includes(rpcName) && (msg.includes("Could not find the function") || msg.includes("does not exist"));
}

export class WorkflowMediaRepository {
    static _testMemoryEnabled = false;

    static enableTestMemoryFallback() {
        if (!envConfig.isTest) {
            throw new MediaError(
                "MEDIA_FORBIDDEN",
                "WorkflowMediaRepository in-memory fallback is prohibited outside NODE_ENV=test",
                { statusCode: 403 }
            );
        }
        WorkflowMediaRepository._testMemoryEnabled = true;
    }

    static disableTestMemoryFallback() {
        WorkflowMediaRepository._testMemoryEnabled = false;
        memoryAssetMedia.length = 0;
    }

    static get useMemoryFallback() {
        return WorkflowMediaRepository._testMemoryEnabled;
    }

    static set useMemoryFallback(val) {
        if (val) {
            WorkflowMediaRepository.enableTestMemoryFallback();
        } else {
            WorkflowMediaRepository.disableTestMemoryFallback();
        }
    }

    static clearMemory() {
        memoryAssetMedia.length = 0;
    }

    static getMemoryStore() {
        return memoryAssetMedia;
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
        return Boolean(WorkflowMediaRepository._testMemoryEnabled);
    }

    client() {
        return supabaseAdmin || supabase;
    }

    async findById(id, select = "*") {
        const { data, error } = await this.client().from(this.tableName).select(select).eq("id", id).maybeSingle();
        if (error) throw error;
        return data ? normalizeRelationRow(data) : null;
    }

    async updateFields(id, fields) {
        const { data, error } = await this.client().from(this.tableName).update(fields).eq("id", id).select().single();
        if (error) throw error;
        return normalizeRelationRow(data);
    }

    async delete(id) {
        const { error } = await this.client().from(this.tableName).delete().eq("id", id);
        if (error) throw error;
    }

    async deleteById(id) {
        return this.delete(id);
    }

    _getClientOrThrow() {
        const client = this.client();
        if (!client || typeof client.from !== "function") {
            throw new MediaError(
                "MEDIA_CONFIG_ERROR",
                "WorkflowMediaRepository: Database client is not wired (production requires a valid database client)",
                { statusCode: 500 }
            );
        }
        return client;
    }

    _nextMemoryVersion(assetId) {
        let maxVersion = 0;
        for (const item of memoryAssetMedia) {
            if (item.asset_id === assetId) {
                const v = Number(item.version_number || 0);
                if (v > maxVersion) maxVersion = v;
            }
        }
        return maxVersion + 1;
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
            const idx = memoryAssetMedia.findIndex(
                (m) => m.asset_id === resolvedAssetId && m.media_id === resolvedMediaId
            );
            if (idx >= 0 && !hasExplicitPrimary) {
                const existing = memoryAssetMedia[idx];
                const preserved = {
                    ...existing,
                    metadata: hasExplicitMetadata ? resolvedMetadata : (existing.metadata || {}),
                };
                memoryAssetMedia[idx] = preserved;
                return normalizeRelationRow(preserved);
            }
            if (resolvedIsPrimary) {
                for (const item of memoryAssetMedia) {
                    if (item.asset_id === resolvedAssetId && item.media_id !== resolvedMediaId) {
                        item.is_primary = false;
                    }
                }
            }
            const existingRow = idx >= 0 ? memoryAssetMedia[idx] : null;
            const row = {
                id: existingRow?.id || randomUUID(),
                asset_id: resolvedAssetId,
                workflow_id: resolvedAssetId,
                media_id: resolvedMediaId,
                version_number: existingRow?.version_number ?? (explicitVersion ?? this._nextMemoryVersion(resolvedAssetId)),
                parent_media_id: resolvedParentMediaId ?? existingRow?.parent_media_id ?? null,
                role: resolvedRole,
                is_primary: resolvedIsPrimary,
                metadata: hasExplicitMetadata ? resolvedMetadata : (existingRow?.metadata || {}),
                created_at: existingRow?.created_at || new Date().toISOString(),
            };
            if (idx >= 0) {
                memoryAssetMedia[idx] = row;
            } else {
                memoryAssetMedia.push(row);
            }
            return normalizeRelationRow(row);
        }

        const client = this._getClientOrThrow();

        // Preferred atomic path when RPC is available and no explicit version_number override is forced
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

    async createMediaInWorkflow(params = {}) {
        return this.linkMedia(params);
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
            const existing = memoryAssetMedia.find(
                (m) => m.asset_id === resolvedAssetId && m.media_id === resolvedMediaId
            );
            if (existing) {
                return normalizeRelationRow({
                    ...existing,
                    is_existing: true,
                });
            }

            if (resolvedSetPrimary) {
                for (const item of memoryAssetMedia) {
                    if (item.asset_id === resolvedAssetId) {
                        item.is_primary = false;
                    }
                }
            }

            const versionNumber = this._nextMemoryVersion(resolvedAssetId);
            const row = {
                id: randomUUID(),
                asset_id: resolvedAssetId,
                workflow_id: resolvedAssetId,
                media_id: resolvedMediaId,
                version_number: versionNumber,
                parent_media_id: resolvedParentMediaId,
                role: resolvedRole,
                is_primary: resolvedSetPrimary,
                metadata: resolvedMetadata,
                created_at: new Date().toISOString(),
            };
            memoryAssetMedia.push(row);

            return normalizeRelationRow({
                ...row,
                is_existing: false,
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

    /**
     * Atomically attach an existing media item to an asset container via `attach_asset_media`.
     */
    async attachMedia({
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
        autoPrimary = true,
        metadata = {},
    } = {}) {
        return this.attachVersion({
            assetId,
            asset_id,
            workflowId,
            workflow_id,
            mediaId,
            media_id,
            role,
            parentMediaId,
            parent_media_id,
            setPrimary,
            set_primary,
            autoPrimary,
            metadata,
        });
    }

    /**
     * Backwards-compatible alias delegating to `attachVersion` (`attach_asset_media` RPC).
     */
    async attachReferenceMedia(params = {}) {
        return this.attachVersion(params);
    }

    async setPrimaryMedia({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id }) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedAssetId || !resolvedMediaId) return null;

        if (this._isMemoryMode()) {
            let found = null;
            for (const item of memoryAssetMedia) {
                if (item.asset_id === resolvedAssetId) {
                    if (item.media_id === resolvedMediaId) {
                        item.is_primary = true;
                        found = item;
                    } else {
                        item.is_primary = false;
                    }
                }
            }
            if (!found) {
                const newRow = {
                    id: randomUUID(),
                    asset_id: resolvedAssetId,
                    workflow_id: resolvedAssetId,
                    media_id: resolvedMediaId,
                    version_number: this._nextMemoryVersion(resolvedAssetId),
                    parent_media_id: null,
                    role: "output",
                    is_primary: true,
                    metadata: {},
                    created_at: new Date().toISOString(),
                };
                memoryAssetMedia.push(newRow);
                return normalizeRelationRow(newRow);
            }
            return normalizeRelationRow({
                asset_id: resolvedAssetId,
                media_id: resolvedMediaId,
                version_number: found.version_number,
                is_primary: true,
            });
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

    /**
     * Atomically claims the primary media slot if and only if no primary media exists.
     */
    async setPrimaryMediaIfNone({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id }) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedAssetId || !resolvedMediaId) return false;

        if (this._isMemoryMode()) {
            const hasPrimary = memoryAssetMedia.some(
                (m) => m.asset_id === resolvedAssetId && m.is_primary === true
            );
            if (hasPrimary) return false;

            const target = memoryAssetMedia.find(
                (m) => m.asset_id === resolvedAssetId && m.media_id === resolvedMediaId
            );
            if (target) {
                target.is_primary = true;
                return true;
            }
            return false;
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
        if (existingPrimary) {
            return false;
        }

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
            for (const item of memoryAssetMedia) {
                if (item.asset_id === resolvedAssetId) {
                    item.is_primary = false;
                }
            }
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
            const found = memoryAssetMedia.find(
                (m) => m.asset_id === assetId && m.is_primary === true
            );
            return found ? normalizeRelationRow(found) : null;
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

    async linkMany({
        assetId,
        asset_id,
        workflowId,
        workflow_id,
        mediaIds = [],
        role,
        stepId,
        step_id,
        sourceType,
        source_type,
        workflowType,
        workflow_type,
    }) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const ids = Array.isArray(mediaIds) ? mediaIds.filter(Boolean) : [];
        if (!resolvedAssetId || ids.length === 0) return [];

        const resolvedRole = inferAssetMediaRole({
            role,
            stepId,
            step_id,
            sourceType,
            source_type,
            workflowType,
            workflow_type,
        });

        if (this._isMemoryMode()) {
            return ids.map((mediaId) => {
                const idx = memoryAssetMedia.findIndex(
                    (m) => m.asset_id === resolvedAssetId && m.media_id === mediaId
                );
                const existing = idx >= 0 ? memoryAssetMedia[idx] : null;
                const row = {
                    id: existing?.id || randomUUID(),
                    asset_id: resolvedAssetId,
                    workflow_id: resolvedAssetId,
                    media_id: mediaId,
                    version_number: existing?.version_number ?? this._nextMemoryVersion(resolvedAssetId),
                    parent_media_id: existing?.parent_media_id ?? null,
                    role: resolvedRole,
                    is_primary: existing?.is_primary ?? false,
                    metadata: existing?.metadata || {},
                    created_at: existing?.created_at || new Date().toISOString(),
                };
                if (idx >= 0) memoryAssetMedia[idx] = row;
                else memoryAssetMedia.push(row);
                return normalizeRelationRow(row);
            });
        }

        const rows = ids.map((mediaId, index) => ({
            asset_id: resolvedAssetId,
            media_id: mediaId,
            version_number: index + 1,
            parent_media_id: null,
            role: resolvedRole,
            is_primary: false,
            metadata: {},
        }));

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .upsert(rows, { onConflict: "asset_id,media_id" })
            .select();
        if (error) throw error;
        return (data || []).map(normalizeRelationRow);
    }

    /**
     * Lists all versioned media rows belonging to an asset ordered by `version_number ASC`.
     */
    async findVersionsByAsset(assetId) {
        if (!assetId) return [];
        if (this._isMemoryMode()) {
            return memoryAssetMedia
                .filter((m) => m.asset_id === assetId)
                .slice()
                .sort((a, b) => Number(a.version_number || 0) - Number(b.version_number || 0))
                .map((row) => hydrateJoinedMediaRow(row));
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

    async findByWorkflow(assetId) {
        return this.findVersionsByAsset(assetId);
    }

    async findByAssetIds(assetIds = []) {
        return this.findByWorkflowIds(assetIds);
    }

    async findByWorkflowIds(assetIds = []) {
        const ids = Array.isArray(assetIds) ? [...new Set(assetIds.filter(Boolean))] : [];
        if (ids.length === 0) return [];
        if (this._isMemoryMode()) {
            return memoryAssetMedia
                .filter((m) => ids.includes(m.asset_id))
                .slice()
                .sort((a, b) => Number(a.version_number || 0) - Number(b.version_number || 0))
                .map((row) => hydrateJoinedMediaRow(row, { includeMediaIdCamel: true }));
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
        return this.findRelationsByWorkflowIds(assetIds);
    }

    async findRelationsByWorkflowIds(assetIds = []) {
        const ids = Array.isArray(assetIds) ? [...new Set(assetIds.filter(Boolean))] : [];
        if (ids.length === 0) return [];
        if (this._isMemoryMode()) {
            return memoryAssetMedia
                .filter((m) => ids.includes(m.asset_id))
                .slice()
                .sort((a, b) => Number(a.version_number || 0) - Number(b.version_number || 0))
                .map((r) => normalizeRelationRow({
                    id: r.id,
                    asset_id: r.asset_id,
                    media_id: r.media_id,
                    version_number: r.version_number,
                    parent_media_id: r.parent_media_id,
                    role: r.role,
                    is_primary: Boolean(r.is_primary),
                    metadata: r.metadata || {},
                    created_at: r.created_at,
                }));
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("id, asset_id, media_id, version_number, parent_media_id, role, is_primary, metadata, created_at")
            .in("asset_id", ids)
            .order("version_number", { ascending: true });
        if (error) throw error;
        return (data || []).map(normalizeRelationRow);
    }

    async findMediaStatusesByAssetIds(assetIds = []) {
        return this.findMediaStatusesByWorkflowIds(assetIds);
    }

    /**
     * Batch-fetches lightweight media status records grouped by asset ID in a single query.
     *
     * @param {string[]} assetIds
     * @returns {Promise<Map<string, Array<{ id: string, status: string|null, url: string|null }>>>}
     */
    async findMediaStatusesByWorkflowIds(assetIds = []) {
        const ids = Array.isArray(assetIds) ? [...new Set(assetIds.filter(Boolean))] : [];
        const grouped = new Map(ids.map((id) => [id, []]));
        if (ids.length === 0) return grouped;

        if (this._isMemoryMode()) {
            const seenByAsset = new Map();
            for (const row of memoryAssetMedia) {
                if (!grouped.has(row.asset_id)) continue;
                let seen = seenByAsset.get(row.asset_id);
                if (!seen) {
                    seen = new Set();
                    seenByAsset.set(row.asset_id, seen);
                }
                if (seen.has(row.media_id)) continue;
                seen.add(row.media_id);
                grouped.get(row.asset_id).push({
                    id: row.media_id,
                    status: row.status ?? null,
                    url: row.url ?? null,
                });
            }
            return grouped;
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
            return memoryAssetMedia
                .filter((m) => m.media_id === mediaId)
                .map((r) => normalizeRelationRow({
                    id: r.id,
                    asset_id: r.asset_id,
                    media_id: r.media_id,
                    version_number: r.version_number,
                    parent_media_id: r.parent_media_id,
                    role: r.role,
                    is_primary: r.is_primary,
                    metadata: r.metadata,
                    created_at: r.created_at,
                }));
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("id, asset_id, media_id, version_number, parent_media_id, role, is_primary, metadata, created_at")
            .eq("media_id", mediaId)
            .order("created_at", { ascending: true });
        if (error) throw error;
        return (data || []).map(normalizeRelationRow);
    }

    async isMediaLinkedToAsset(params = {}) {
        return this.isMediaLinkedToWorkflow(params);
    }

    async isMediaLinkedToWorkflow({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id }) {
        const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedAssetId || !resolvedMediaId) return false;
        if (this._isMemoryMode()) {
            return memoryAssetMedia.some(
                (m) => m.asset_id === resolvedAssetId && m.media_id === resolvedMediaId
            );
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
            for (let i = memoryAssetMedia.length - 1; i >= 0; i--) {
                const item = memoryAssetMedia[i];
                const matchesAsset = !resolvedAssetId || item.asset_id === resolvedAssetId;
                const matchesMedia = !resolvedMediaId || item.media_id === resolvedMediaId;
                const matchesRole = !normalizedRole || item.role === normalizedRole;
                if (matchesAsset && matchesMedia && matchesRole) {
                    memoryAssetMedia.splice(i, 1);
                }
            }
            return;
        }

        let query = this._getClientOrThrow()
            .from(this.tableName)
            .delete();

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

    async unlinkByWorkflow(assetId) {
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
            let total = memoryAssetMedia.filter((m) => m.media_id === mediaId).length;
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
     * Uses row-level lock (FOR UPDATE) in PostgreSQL to serialize against concurrent attachments.
     *
     * Returns: { unlinked: boolean, is_orphan: boolean, storage_url: string|null, remaining_links: number, was_primary: boolean }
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
            const matchingIndices = [];
            let wasPrimary = false;
            for (let i = 0; i < memoryAssetMedia.length; i++) {
                const m = memoryAssetMedia[i];
                if (
                    m.asset_id === resolvedAssetId &&
                    m.media_id === resolvedMediaId &&
                    (!normalizedRole || m.role === normalizedRole)
                ) {
                    matchingIndices.push(i);
                    if (m.is_primary) wasPrimary = true;
                }
            }

            if (matchingIndices.length === 0) {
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

            for (let i = matchingIndices.length - 1; i >= 0; i--) {
                memoryAssetMedia.splice(matchingIndices[i], 1);
            }

            const remaining = await this.countLinksForMedia(resolvedMediaId, {
                characterMediaRepo,
                elementMediaRepo,
            });
            const isOrphan = remaining === 0;

            return {
                unlinked: true,
                is_orphan: isOrphan,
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
}

export { WorkflowMediaRepository as AssetMediaRepository };
