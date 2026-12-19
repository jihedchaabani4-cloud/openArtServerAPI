/**
 * System 4 (Media — Elements Module): Dedicated Media Junction Repository (Internal)
 *
 * Exclusive persistence owner of `public.element_media` and its 4 atomic Postgres RPCs:
 *   - attach_element_media
 *   - set_element_cover_media
 *   - set_element_cover_media_if_none
 *   - unlink_element_media_and_reap_orphan (3-table cross-junction safe)
 *
 * Equal images (flat max 6 total, ZERO `role`) and explicit `is_cover`.
 * Isolated inside internal/db/ per Rule 12.
 */

import { randomUUID } from "node:crypto";
import { supabase, supabaseAdmin } from "./elementClient.js";
import { ElementsError } from "../errors.js";
import { envConfig } from "#shared";

const memoryElementMedia = [];

function resolvePairArgs(firstArg, secondArg, idKey, snakeIdKey) {
    if (firstArg && typeof firstArg === "object") {
        return {
            entityId: firstArg[idKey] || firstArg[snakeIdKey] || null,
            mediaId: firstArg.mediaId || firstArg.media_id || null,
        };
    }
    return {
        entityId: firstArg || null,
        mediaId: secondArg || null,
    };
}

function resolveEntityIdArg(arg, idKey, snakeIdKey) {
    if (arg && typeof arg === "object") {
        return arg[idKey] || arg[snakeIdKey] || null;
    }
    return arg || null;
}

function isMissingRpcError(error, fnName) {
    if (!error) return false;
    if (error.code === "42883" || error.code === "PGRST202") return true;
    const msg = typeof error.message === "string" ? error.message : "";
    return (
        msg.includes(fnName) &&
        (msg.includes("Could not find the function") || msg.includes("does not exist"))
    );
}

function hydrateJoinedRow(row) {
    const media = Array.isArray(row.media) ? row.media[0] : row.media;
    const mediaMeta = media?.metadata && typeof media.metadata === "object" ? media.metadata : {};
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
        id: media?.id || row.media_id,
        link_id: row.id || null,
        media_id: row.media_id,
        mediaId: row.media_id,
        element_id: row.element_id,
        elementId: row.element_id,
        is_cover: Boolean(row.is_cover),
        isCover: Boolean(row.is_cover),
        metadata: row.metadata || {},
        element_media_created_at: row.created_at,
        created_at: row.created_at,
    };
}

function mapMemoryRow(row) {
    return {
        id: row.media_id,
        link_id: row.id || null,
        media_id: row.media_id,
        mediaId: row.media_id,
        element_id: row.element_id,
        elementId: row.element_id,
        is_cover: Boolean(row.is_cover),
        isCover: Boolean(row.is_cover),
        metadata: row.metadata || {},
        element_media_created_at: row.created_at,
        created_at: row.created_at,
    };
}

export class ElementMediaRepository {
    static _testMemoryEnabled = false;

    static enableTestMemoryFallback() {
        if (!envConfig.isTest) {
            throw new ElementsError(
                "ELEMENTS_FORBIDDEN",
                "ElementMediaRepository in-memory fallback is prohibited outside NODE_ENV=test",
                { statusCode: 403 }
            );
        }
        ElementMediaRepository._testMemoryEnabled = true;
    }

    static disableTestMemoryFallback() {
        ElementMediaRepository._testMemoryEnabled = false;
        memoryElementMedia.length = 0;
    }

    static get useMemoryFallback() {
        return ElementMediaRepository._testMemoryEnabled;
    }

    static set useMemoryFallback(val) {
        if (val) {
            ElementMediaRepository.enableTestMemoryFallback();
        } else {
            ElementMediaRepository.disableTestMemoryFallback();
        }
    }

    static clearMemory() {
        memoryElementMedia.length = 0;
    }

    static getMemoryStore() {
        return memoryElementMedia;
    }

    constructor() {
        this.tableName = "element_media";
        this.parentTableName = "elements";
    }

    _isMemoryMode() {
        if (!envConfig.isTest) {
            return false;
        }
        if (Object.prototype.hasOwnProperty.call(this, "client")) {
            return false;
        }
        return Boolean(ElementMediaRepository._testMemoryEnabled);
    }

    client() {
        return supabaseAdmin || supabase;
    }

    _getClientOrThrow() {
        const client = this.client();
        if (!client || typeof client.from !== "function") {
            throw new ElementsError(
                "ELEMENTS_CONFIG_ERROR",
                "ElementMediaRepository: Database client is not wired (production requires a valid database client)",
                { statusCode: 500 }
            );
        }
        return client;
    }

    async findByElement(elementId) {
        if (!elementId) return [];
        if (this._isMemoryMode()) {
            return memoryElementMedia
                .filter((row) => row.element_id === elementId)
                .map(mapMemoryRow);
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                id,
                element_id,
                media_id,
                is_cover,
                metadata,
                created_at,
                media:media_id (*)
            `)
            .eq("element_id", elementId)
            .order("created_at", { ascending: true });

        if (error) throw error;
        return (data || []).map(hydrateJoinedRow);
    }

    async findByElementIds(elementIds = []) {
        const ids = Array.isArray(elementIds) ? [...new Set(elementIds.filter(Boolean))] : [];
        if (ids.length === 0) return [];
        if (this._isMemoryMode()) {
            return memoryElementMedia
                .filter((row) => ids.includes(row.element_id))
                .map(mapMemoryRow);
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                id,
                element_id,
                media_id,
                is_cover,
                metadata,
                created_at,
                media:media_id (
                    id,
                    project_id,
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
            .in("element_id", ids)
            .order("created_at", { ascending: true });

        if (error) throw error;
        return (data || [])
            .map((row) => {
                const media = Array.isArray(row.media) ? row.media[0] : row.media;
                if (!media) return null;
                return hydrateJoinedRow(row);
            })
            .filter(Boolean);
    }

    async findByMedia(mediaId) {
        if (!mediaId) return [];
        if (this._isMemoryMode()) {
            return memoryElementMedia
                .filter((row) => row.media_id === mediaId)
                .map((row) => ({
                    id: row.id,
                    element_id: row.element_id,
                    media_id: row.media_id,
                    is_cover: Boolean(row.is_cover),
                    created_at: row.created_at,
                }));
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("id, element_id, media_id, is_cover, created_at")
            .eq("media_id", mediaId)
            .order("created_at", { ascending: true });

        if (error) throw error;
        return data || [];
    }

    async getCoverMedia(elementId) {
        if (!elementId) return null;
        if (this._isMemoryMode()) {
            const found = memoryElementMedia.find(
                (row) => row.element_id === elementId && row.is_cover === true
            );
            return found ? mapMemoryRow(found) : null;
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                id,
                element_id,
                media_id,
                is_cover,
                metadata,
                created_at,
                media:media_id (*)
            `)
            .eq("element_id", elementId)
            .eq("is_cover", true)
            .limit(1)
            .maybeSingle();

        if (error) throw error;
        if (!data) return null;
        return hydrateJoinedRow(data);
    }

    async attachMedia({
        elementId,
        element_id,
        mediaId,
        media_id,
        maxAllowed = null,
        autoCover = true,
    } = {}) {
        const resolvedElementId = elementId || element_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedElementId || !resolvedMediaId) return null;

        const resolvedAutoCover =
            autoCover === undefined || autoCover === null ? true : Boolean(autoCover);

        if (this._isMemoryMode()) {
            const existing = memoryElementMedia.find(
                (row) => row.element_id === resolvedElementId && row.media_id === resolvedMediaId
            );
            const currentCount = memoryElementMedia.filter(
                (row) => row.element_id === resolvedElementId
            ).length;

            if (existing) {
                return {
                    element_id: resolvedElementId,
                    media_id: resolvedMediaId,
                    is_cover: Boolean(existing.is_cover),
                    current_count: currentCount,
                    max_allowed: maxAllowed,
                    is_existing: true,
                };
            }

            const hasQuota = maxAllowed !== null && maxAllowed !== undefined;
            if (hasQuota && currentCount >= maxAllowed) {
                const quotaErr = new Error(
                    `Maximum ${maxAllowed} reference images allowed per element. Current: ${currentCount}`
                );
                quotaErr.code = "23514";
                quotaErr.hint = "element_media_quota_exceeded";
                quotaErr.statusCode = 400;
                throw quotaErr;
            }

            const hasCover = memoryElementMedia.some(
                (row) => row.element_id === resolvedElementId && row.is_cover === true
            );
            const isCover = resolvedAutoCover ? !hasCover : false;

            memoryElementMedia.push({
                id: randomUUID(),
                element_id: resolvedElementId,
                media_id: resolvedMediaId,
                is_cover: isCover,
                metadata: {},
                created_at: new Date().toISOString(),
            });

            return {
                element_id: resolvedElementId,
                media_id: resolvedMediaId,
                is_cover: isCover,
                current_count: currentCount + 1,
                max_allowed: maxAllowed,
                is_existing: false,
            };
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic media attach RPC 'attach_element_media' is unavailable");
            unavailableErr.code = "ATTACH_RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data, error } = await client.rpc("attach_element_media", {
            p_element_id: resolvedElementId,
            p_media_id: resolvedMediaId,
            p_max_allowed: maxAllowed,
            p_auto_cover: resolvedAutoCover,
        });

        if (error) {
            if (isMissingRpcError(error, "attach_element_media")) {
                const unavailableErr = new Error("Atomic media attach RPC 'attach_element_media' is unavailable");
                unavailableErr.code = "ATTACH_RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            throw error;
        }

        return data || {
            element_id: resolvedElementId,
            media_id: resolvedMediaId,
            is_cover: false,
            current_count: 0,
            max_allowed: maxAllowed,
            is_existing: false,
        };
    }

    async setCoverMedia(elementIdOrObj, mediaIdArg) {
        const { entityId: resolvedElementId, mediaId: resolvedMediaId } = resolvePairArgs(
            elementIdOrObj,
            mediaIdArg,
            "elementId",
            "element_id"
        );
        if (!resolvedElementId || !resolvedMediaId) return null;

        if (this._isMemoryMode()) {
            const target = memoryElementMedia.find(
                (row) => row.element_id === resolvedElementId && row.media_id === resolvedMediaId
            );
            if (!target) {
                const err = new Error(`Media ${resolvedMediaId} is not associated with element ${resolvedElementId}`);
                err.code = "P0002";
                err.statusCode = 404;
                throw err;
            }
            for (const row of memoryElementMedia) {
                if (row.element_id === resolvedElementId) {
                    row.is_cover = row.media_id === resolvedMediaId;
                }
            }
            return {
                element_id: resolvedElementId,
                media_id: resolvedMediaId,
                is_cover: true,
            };
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic cover media switch RPC 'set_element_cover_media' is unavailable");
            unavailableErr.code = "RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data, error } = await client.rpc("set_element_cover_media", {
            p_element_id: resolvedElementId,
            p_media_id: resolvedMediaId,
        });

        if (error) {
            if (isMissingRpcError(error, "set_element_cover_media")) {
                const unavailableErr = new Error("Atomic cover media switch RPC 'set_element_cover_media' is unavailable");
                unavailableErr.code = "RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            throw error;
        }

        return data || {
            element_id: resolvedElementId,
            media_id: resolvedMediaId,
            is_cover: true,
        };
    }

    async setCoverMediaIfNone(elementIdOrObj, mediaIdArg) {
        const { entityId: resolvedElementId, mediaId: resolvedMediaId } = resolvePairArgs(
            elementIdOrObj,
            mediaIdArg,
            "elementId",
            "element_id"
        );
        if (!resolvedElementId || !resolvedMediaId) return false;

        if (this._isMemoryMode()) {
            const target = memoryElementMedia.find(
                (row) => row.element_id === resolvedElementId && row.media_id === resolvedMediaId
            );
            if (!target) {
                const err = new Error(`Media ${resolvedMediaId} is not associated with element ${resolvedElementId}`);
                err.code = "P0002";
                err.statusCode = 404;
                throw err;
            }
            const hasCover = memoryElementMedia.some(
                (row) => row.element_id === resolvedElementId && row.is_cover === true
            );
            if (hasCover) return false;
            target.is_cover = true;
            return true;
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic cover media RPC 'set_element_cover_media_if_none' is unavailable");
            unavailableErr.code = "RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data, error } = await client.rpc("set_element_cover_media_if_none", {
            p_element_id: resolvedElementId,
            p_media_id: resolvedMediaId,
        });

        if (error) {
            if (error.code === "23505") return false;
            if (isMissingRpcError(error, "set_element_cover_media_if_none")) {
                const unavailableErr = new Error("Atomic cover media RPC 'set_element_cover_media_if_none' is unavailable");
                unavailableErr.code = "RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            throw error;
        }

        return Boolean(data?.established ?? data?.is_cover);
    }

    async clearCoverMedia(elementIdOrObj) {
        const resolvedElementId = resolveEntityIdArg(elementIdOrObj, "elementId", "element_id");
        if (!resolvedElementId) return;

        if (this._isMemoryMode()) {
            for (const row of memoryElementMedia) {
                if (row.element_id === resolvedElementId) {
                    row.is_cover = false;
                }
            }
            return;
        }

        const client = this._getClientOrThrow();
        const { error: linkErr } = await client
            .from(this.tableName)
            .update({ is_cover: false })
            .eq("element_id", resolvedElementId)
            .eq("is_cover", true);
        if (linkErr) throw linkErr;
    }

    async unlinkAndReapOrphan(elementIdOrObj, mediaIdArg) {
        const parsed = resolvePairArgs(elementIdOrObj, mediaIdArg, "elementId", "element_id");
        const resolvedElementId = parsed.entityId;
        const resolvedMediaId = parsed.mediaId;

        if (!resolvedElementId || !resolvedMediaId) {
            return {
                unlinked: false,
                is_orphan: false,
                storage_url: null,
                remaining_links: 0,
                was_cover: false,
                reason: "missing_ids",
            };
        }

        if (this._isMemoryMode()) {
            const matchingIndices = [];
            let wasCover = false;
            for (let i = 0; i < memoryElementMedia.length; i++) {
                const row = memoryElementMedia[i];
                if (row.element_id === resolvedElementId && row.media_id === resolvedMediaId) {
                    matchingIndices.push(i);
                    if (row.is_cover === true) wasCover = true;
                }
            }

            if (matchingIndices.length === 0) {
                const currentRemaining = memoryElementMedia.filter((r) => r.media_id === resolvedMediaId).length;
                return {
                    unlinked: false,
                    is_orphan: false,
                    storage_url: null,
                    remaining_links: currentRemaining,
                    was_cover: false,
                    reason: "relation_not_found",
                };
            }

            for (let i = matchingIndices.length - 1; i >= 0; i--) {
                memoryElementMedia.splice(matchingIndices[i], 1);
            }

            const remaining = memoryElementMedia.filter((r) => r.media_id === resolvedMediaId).length;
            return {
                unlinked: true,
                is_orphan: remaining === 0,
                storage_url: null,
                remaining_links: remaining,
                was_cover: wasCover,
            };
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic media unlink RPC 'unlink_element_media_and_reap_orphan' is unavailable");
            unavailableErr.code = "RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data, error } = await client.rpc("unlink_element_media_and_reap_orphan", {
            p_element_id: resolvedElementId,
            p_media_id: resolvedMediaId,
        });

        if (error) {
            if (isMissingRpcError(error, "unlink_element_media_and_reap_orphan")) {
                const unavailableErr = new Error("Atomic media unlink RPC 'unlink_element_media_and_reap_orphan' is unavailable");
                unavailableErr.code = "RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            throw error;
        }

        if (!data) {
            return {
                unlinked: false,
                is_orphan: false,
                storage_url: null,
                remaining_links: 0,
                was_cover: false,
            };
        }

        return {
            unlinked: Boolean(data.unlinked),
            is_orphan: Boolean(data.is_orphan),
            storage_url: data.storage_url || null,
            remaining_links: Number(data.remaining_links || 0),
            was_cover: Boolean(data.was_cover),
            ...(data.reason ? { reason: data.reason } : {}),
        };
    }

    async countLinksForMedia(mediaId) {
        if (!mediaId) return 0;
        if (this._isMemoryMode()) {
            return memoryElementMedia.filter((row) => row.media_id === mediaId).length;
        }

        const { count, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("media_id", { count: "exact", head: true })
            .eq("media_id", mediaId);

        if (error) throw error;
        return count || 0;
    }
}

export const elementMediaRepository = new ElementMediaRepository();
export default elementMediaRepository;
