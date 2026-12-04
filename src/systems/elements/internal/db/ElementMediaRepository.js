/**
 * System 7: Elements — Dedicated Media Junction Repository (Internal)
 *
 * Exclusive persistence owner of `public.element_media` and its 4 atomic T1 Postgres RPCs:
 *   - attach_element_media
 *   - set_element_primary_media
 *   - set_element_primary_media_if_none
 *   - unlink_element_media_and_reap_orphan (3-table cross-junction safe)
 *
 * Isolated inside internal/db/ per Rule 12.
 */

import { randomUUID } from "node:crypto";
import { supabase, supabaseAdmin } from "./elementClient.js";
import { ElementsError } from "../errors.js";
import { envConfig } from "#shared";

const ALLOWED_ROLES = new Set(["detail", "reference", "sheet"]);
const memoryElementMedia = [];

function normalizeRole(role, fallback = "detail") {
    if (role === null || role === undefined || role === "") return fallback;
    return String(role).trim().toLowerCase();
}

function resolvePairArgs(firstArg, secondArg, idKey, snakeIdKey) {
    if (firstArg && typeof firstArg === "object") {
        return {
            entityId: firstArg[idKey] || firstArg[snakeIdKey] || null,
            mediaId: firstArg.mediaId || firstArg.media_id || null,
            role: firstArg.role ?? null,
        };
    }
    return {
        entityId: firstArg || null,
        mediaId: secondArg || null,
        role: null,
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
        role: row.role,
        mediaRole: row.role,
        is_primary: Boolean(row.is_primary),
        isPrimary: Boolean(row.is_primary),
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
        role: row.role,
        mediaRole: row.role,
        is_primary: Boolean(row.is_primary),
        isPrimary: Boolean(row.is_primary),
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
        this.parentTableName = "element";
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
                role,
                is_primary,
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
                role,
                is_primary,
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
                    role: row.role,
                    is_primary: Boolean(row.is_primary),
                    created_at: row.created_at,
                }));
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("id, element_id, media_id, role, is_primary, created_at")
            .eq("media_id", mediaId)
            .order("created_at", { ascending: true });

        if (error) throw error;
        return data || [];
    }

    async getPrimaryMedia(elementId) {
        if (!elementId) return null;
        if (this._isMemoryMode()) {
            const found = memoryElementMedia.find(
                (row) => row.element_id === elementId && row.is_primary === true
            );
            return found ? mapMemoryRow(found) : null;
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                id,
                element_id,
                media_id,
                role,
                is_primary,
                metadata,
                created_at,
                media:media_id (*)
            `)
            .eq("element_id", elementId)
            .eq("is_primary", true)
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
        role = "detail",
        maxAllowed = null,
        autoPrimary = true,
    } = {}) {
        const resolvedElementId = elementId || element_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedElementId || !resolvedMediaId) return null;

        const resolvedRole = normalizeRole(role, "detail");
        const resolvedAutoPrimary =
            autoPrimary === undefined || autoPrimary === null ? true : Boolean(autoPrimary);

        if (this._isMemoryMode()) {
            const existing = memoryElementMedia.find(
                (row) => row.element_id === resolvedElementId && row.media_id === resolvedMediaId
            );
            const roleCount = memoryElementMedia.filter(
                (row) => row.element_id === resolvedElementId && row.role === resolvedRole
            ).length;

            if (existing) {
                return {
                    element_id: resolvedElementId,
                    media_id: resolvedMediaId,
                    role: existing.role,
                    is_primary: Boolean(existing.is_primary),
                    current_count: roleCount,
                    max_allowed: maxAllowed,
                    is_existing: true,
                };
            }

            if (!ALLOWED_ROLES.has(resolvedRole)) {
                const roleErr = new Error(`Invalid element_media role: ${resolvedRole}`);
                roleErr.code = "23514";
                roleErr.statusCode = 400;
                throw roleErr;
            }

            const hasQuota = maxAllowed !== null && maxAllowed !== undefined;
            if (hasQuota && roleCount >= maxAllowed) {
                const quotaErr = new Error(
                    `Maximum ${maxAllowed} reference images allowed per element. Current: ${roleCount}`
                );
                quotaErr.code = "23514";
                quotaErr.hint = "element_media_quota_exceeded";
                quotaErr.statusCode = 400;
                throw quotaErr;
            }

            const hasPrimary = memoryElementMedia.some(
                (row) => row.element_id === resolvedElementId && row.is_primary === true
            );
            const isPrimary = resolvedAutoPrimary ? !hasPrimary : false;

            memoryElementMedia.push({
                id: randomUUID(),
                element_id: resolvedElementId,
                media_id: resolvedMediaId,
                role: resolvedRole,
                is_primary: isPrimary,
                metadata: {},
                created_at: new Date().toISOString(),
            });

            return {
                element_id: resolvedElementId,
                media_id: resolvedMediaId,
                role: resolvedRole,
                is_primary: isPrimary,
                current_count: roleCount + 1,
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
            p_role: resolvedRole,
            p_max_allowed: maxAllowed,
            p_auto_primary: resolvedAutoPrimary,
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
            role: resolvedRole,
            is_primary: false,
            is_existing: false,
        };
    }

    async setPrimaryMedia(elementIdOrObj, mediaIdArg) {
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
                    row.is_primary = row.media_id === resolvedMediaId;
                }
            }
            return {
                element_id: resolvedElementId,
                media_id: resolvedMediaId,
                is_primary: true,
            };
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic primary media switch RPC 'set_element_primary_media' is unavailable");
            unavailableErr.code = "RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data, error } = await client.rpc("set_element_primary_media", {
            p_element_id: resolvedElementId,
            p_media_id: resolvedMediaId,
        });

        if (error) {
            if (isMissingRpcError(error, "set_element_primary_media")) {
                const unavailableErr = new Error("Atomic primary media switch RPC 'set_element_primary_media' is unavailable");
                unavailableErr.code = "RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            throw error;
        }

        return data || {
            element_id: resolvedElementId,
            media_id: resolvedMediaId,
            is_primary: true,
        };
    }

    async setPrimaryMediaIfNone(elementIdOrObj, mediaIdArg) {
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
            const hasPrimary = memoryElementMedia.some(
                (row) => row.element_id === resolvedElementId && row.is_primary === true
            );
            if (hasPrimary) return false;
            target.is_primary = true;
            return true;
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic primary media RPC 'set_element_primary_media_if_none' is unavailable");
            unavailableErr.code = "RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data, error } = await client.rpc("set_element_primary_media_if_none", {
            p_element_id: resolvedElementId,
            p_media_id: resolvedMediaId,
        });

        if (error) {
            if (error.code === "23505") return false;
            if (isMissingRpcError(error, "set_element_primary_media_if_none")) {
                const unavailableErr = new Error("Atomic primary media RPC 'set_element_primary_media_if_none' is unavailable");
                unavailableErr.code = "RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            throw error;
        }

        return Boolean(data?.established ?? data?.is_primary);
    }

    async clearPrimaryMedia(elementIdOrObj) {
        const resolvedElementId = resolveEntityIdArg(elementIdOrObj, "elementId", "element_id");
        if (!resolvedElementId) return;

        if (this._isMemoryMode()) {
            for (const row of memoryElementMedia) {
                if (row.element_id === resolvedElementId) {
                    row.is_primary = false;
                }
            }
            return;
        }

        const client = this._getClientOrThrow();
        const { error: linkErr } = await client
            .from(this.tableName)
            .update({ is_primary: false })
            .eq("element_id", resolvedElementId)
            .eq("is_primary", true);
        if (linkErr) throw linkErr;

        const { error: parentErr } = await client
            .from(this.parentTableName)
            .update({ primary_media_id: null })
            .eq("id", resolvedElementId);
        if (parentErr) throw parentErr;
    }

    async unlinkAndReapOrphan(elementIdOrObj, mediaIdArg, roleArg = null) {
        const parsed = resolvePairArgs(elementIdOrObj, mediaIdArg, "elementId", "element_id");
        const resolvedElementId = parsed.entityId;
        const resolvedMediaId = parsed.mediaId;
        const rawRole =
            elementIdOrObj && typeof elementIdOrObj === "object"
                ? (elementIdOrObj.role ?? null)
                : roleArg;
        const normalizedRole = rawRole ? normalizeRole(rawRole, null) : null;

        if (!resolvedElementId || !resolvedMediaId) {
            return {
                unlinked: false,
                is_orphan: false,
                storage_url: null,
                remaining_links: 0,
                was_primary: false,
                reason: "missing_ids",
            };
        }

        if (this._isMemoryMode()) {
            const matchingIndices = [];
            let wasPrimary = false;
            for (let i = 0; i < memoryElementMedia.length; i++) {
                const row = memoryElementMedia[i];
                if (
                    row.element_id === resolvedElementId &&
                    row.media_id === resolvedMediaId &&
                    (!normalizedRole || row.role === normalizedRole)
                ) {
                    matchingIndices.push(i);
                    if (row.is_primary === true) wasPrimary = true;
                }
            }

            if (matchingIndices.length === 0) {
                const currentRemaining = memoryElementMedia.filter((r) => r.media_id === resolvedMediaId).length;
                return {
                    unlinked: false,
                    is_orphan: false,
                    storage_url: null,
                    remaining_links: currentRemaining,
                    was_primary: false,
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
                was_primary: wasPrimary,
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
            p_role: normalizedRole,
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
                was_primary: false,
            };
        }

        return {
            unlinked: Boolean(data.unlinked),
            is_orphan: Boolean(data.is_orphan),
            storage_url: data.storage_url || null,
            remaining_links: Number(data.remaining_links || 0),
            was_primary: Boolean(data.was_primary),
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
