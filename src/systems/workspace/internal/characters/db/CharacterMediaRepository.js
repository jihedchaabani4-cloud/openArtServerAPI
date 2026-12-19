/**
 * System 4 (Media / Characters) — Dedicated Media Junction Repository (Internal)
 *
 * Exclusive persistence owner of `public.character_media` (pure `role` in `('sheet', 'detail')`)
 * and its 2 atomic Postgres RPCs:
 *   - attach_character_media
 *   - unlink_character_media_and_reap_orphan (3-table cross-junction safe)
 *
 * Isolated inside internal/db/ per Rule 12.
 */

import { randomUUID } from "node:crypto";
import { supabase, supabaseAdmin } from "./characterClient.js";
import { CharactersError } from "../errors.js";
import { envConfig } from "#shared";

const ALLOWED_ROLES = new Set(["sheet", "detail"]);
const memoryCharacterMedia = [];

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
        character_id: row.character_id,
        characterId: row.character_id,
        role: row.role,
        mediaRole: row.role,
        metadata: row.metadata || {},
        character_media_created_at: row.created_at,
        created_at: row.created_at,
    };
}

function mapMemoryRow(row) {
    return {
        id: row.media_id,
        link_id: row.id || null,
        media_id: row.media_id,
        mediaId: row.media_id,
        character_id: row.character_id,
        characterId: row.character_id,
        role: row.role,
        mediaRole: row.role,
        metadata: row.metadata || {},
        character_media_created_at: row.created_at,
        created_at: row.created_at,
    };
}

export class CharacterMediaRepository {
    static _testMemoryEnabled = false;

    static enableTestMemoryFallback() {
        if (!envConfig.isTest) {
            throw new CharactersError(
                "CHARACTERS_FORBIDDEN",
                "CharacterMediaRepository in-memory fallback is prohibited outside NODE_ENV=test",
                { statusCode: 403 }
            );
        }
        CharacterMediaRepository._testMemoryEnabled = true;
    }

    static disableTestMemoryFallback() {
        CharacterMediaRepository._testMemoryEnabled = false;
        memoryCharacterMedia.length = 0;
    }

    static get useMemoryFallback() {
        return CharacterMediaRepository._testMemoryEnabled;
    }

    static set useMemoryFallback(val) {
        if (val) {
            CharacterMediaRepository.enableTestMemoryFallback();
        } else {
            CharacterMediaRepository.disableTestMemoryFallback();
        }
    }

    static clearMemory() {
        memoryCharacterMedia.length = 0;
    }

    static getMemoryStore() {
        return memoryCharacterMedia;
    }

    constructor() {
        this.tableName = "character_media";
        this.parentTableName = "characters";
    }

    _isMemoryMode() {
        if (!envConfig.isTest) {
            return false;
        }
        if (Object.prototype.hasOwnProperty.call(this, "client")) {
            return false;
        }
        return Boolean(CharacterMediaRepository._testMemoryEnabled);
    }

    client() {
        return supabaseAdmin || supabase;
    }

    _getClientOrThrow() {
        const client = this.client();
        if (!client || typeof client.from !== "function") {
            throw new CharactersError(
                "CHARACTERS_CONFIG_ERROR",
                "CharacterMediaRepository: Database client is not wired (production requires a valid database client)",
                { statusCode: 500 }
            );
        }
        return client;
    }

    async findByCharacter(characterId) {
        if (!characterId) return [];
        if (this._isMemoryMode()) {
            return memoryCharacterMedia
                .filter((row) => row.character_id === characterId)
                .map(mapMemoryRow);
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                id,
                character_id,
                media_id,
                role,
                metadata,
                created_at,
                media:media_id (*)
            `)
            .eq("character_id", characterId)
            .order("created_at", { ascending: true });

        if (error) throw error;
        return (data || []).map(hydrateJoinedRow);
    }

    async findByCharacterIds(characterIds = []) {
        const ids = Array.isArray(characterIds) ? [...new Set(characterIds.filter(Boolean))] : [];
        if (ids.length === 0) return [];
        if (this._isMemoryMode()) {
            return memoryCharacterMedia
                .filter((row) => ids.includes(row.character_id))
                .map(mapMemoryRow);
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                id,
                character_id,
                media_id,
                role,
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
            .in("character_id", ids)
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
            return memoryCharacterMedia
                .filter((row) => row.media_id === mediaId)
                .map((row) => ({
                    id: row.id,
                    character_id: row.character_id,
                    media_id: row.media_id,
                    role: row.role,
                    created_at: row.created_at,
                }));
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("id, character_id, media_id, role, created_at")
            .eq("media_id", mediaId)
            .order("created_at", { ascending: true });

        if (error) throw error;
        return data || [];
    }

    async getLatestSheetMedia(characterId) {
        if (!characterId) return null;
        if (this._isMemoryMode()) {
            const sheetEntries = [];
            for (let i = 0; i < memoryCharacterMedia.length; i++) {
                const row = memoryCharacterMedia[i];
                if (row.character_id === characterId && row.role === "sheet") {
                    const ts = Date.parse(row.created_at || "");
                    sheetEntries.push({ row, index: i, ts: Number.isNaN(ts) ? -Infinity : ts });
                }
            }
            if (sheetEntries.length === 0) return null;
            sheetEntries.sort((a, b) => {
                if (a.ts !== b.ts) return b.ts - a.ts;
                return b.index - a.index;
            });
            const preferred =
                sheetEntries.find((entry) => {
                    const st = entry.row.status ?? entry.row.media?.status;
                    return String(st || "").trim().toLowerCase() !== "failed";
                }) || sheetEntries[0];
            return mapMemoryRow(preferred.row);
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                id,
                character_id,
                media_id,
                role,
                metadata,
                created_at,
                media:media_id (*)
            `)
            .eq("character_id", characterId)
            .eq("role", "sheet")
            .order("created_at", { ascending: false });

        if (error) throw error;
        const rows = (data || []).map(hydrateJoinedRow);
        if (rows.length === 0) return null;
        return rows.find((row) => String(row.status || "").trim().toLowerCase() !== "failed") || rows[0];
    }

    async attachMedia({
        characterId,
        character_id,
        mediaId,
        media_id,
        role = "detail",
        maxAllowed = null,
    } = {}) {
        const resolvedCharacterId = characterId || character_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedCharacterId || !resolvedMediaId) return null;

        const resolvedRole = normalizeRole(role, "detail");

        if (this._isMemoryMode()) {
            if (!ALLOWED_ROLES.has(resolvedRole)) {
                const roleErr = new Error(`Invalid character_media role: ${resolvedRole}`);
                roleErr.code = "22023";
                roleErr.statusCode = 400;
                throw roleErr;
            }

            const existing = memoryCharacterMedia.find(
                (row) => row.character_id === resolvedCharacterId && row.media_id === resolvedMediaId
            );

            if (existing) {
                let effectiveRole = existing.role;
                if (resolvedRole === "sheet") {
                    const maxCharMs = memoryCharacterMedia
                        .filter((row) => row.character_id === resolvedCharacterId)
                        .reduce((max, row) => Math.max(max, Date.parse(row.created_at || "") || 0), 0);
                    existing.role = "sheet";
                    existing.created_at = new Date(Math.max(Date.now(), maxCharMs + 1)).toISOString();
                    effectiveRole = "sheet";

                    const idx = memoryCharacterMedia.indexOf(existing);
                    if (idx !== -1 && idx !== memoryCharacterMedia.length - 1) {
                        memoryCharacterMedia.splice(idx, 1);
                        memoryCharacterMedia.push(existing);
                    }
                }

                const postCount = memoryCharacterMedia.filter(
                    (row) => row.character_id === resolvedCharacterId && row.role === effectiveRole
                ).length;

                return {
                    character_id: resolvedCharacterId,
                    media_id: resolvedMediaId,
                    role: effectiveRole,
                    current_count: postCount,
                    max_allowed: maxAllowed,
                    is_existing: true,
                };
            }

            const roleCount = memoryCharacterMedia.filter(
                (row) => row.character_id === resolvedCharacterId && row.role === resolvedRole
            ).length;

            const hasQuota = maxAllowed !== null && maxAllowed !== undefined;
            if (hasQuota && roleCount >= maxAllowed) {
                const quotaErr = new Error(
                    `Maximum ${maxAllowed} reference images allowed per character. Current: ${roleCount}`
                );
                quotaErr.code = "23514";
                quotaErr.hint = "character_media_quota_exceeded";
                quotaErr.statusCode = 400;
                throw quotaErr;
            }

            memoryCharacterMedia.push({
                id: randomUUID(),
                character_id: resolvedCharacterId,
                media_id: resolvedMediaId,
                role: resolvedRole,
                metadata: {},
                created_at: new Date().toISOString(),
            });

            return {
                character_id: resolvedCharacterId,
                media_id: resolvedMediaId,
                role: resolvedRole,
                current_count: roleCount + 1,
                max_allowed: maxAllowed,
                is_existing: false,
            };
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic media attach RPC 'attach_character_media' is unavailable");
            unavailableErr.code = "ATTACH_RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data, error } = await client.rpc("attach_character_media", {
            p_character_id: resolvedCharacterId,
            p_media_id: resolvedMediaId,
            p_role: resolvedRole,
            p_max_allowed: maxAllowed,
        });

        if (error) {
            if (isMissingRpcError(error, "attach_character_media")) {
                const unavailableErr = new Error("Atomic media attach RPC 'attach_character_media' is unavailable");
                unavailableErr.code = "ATTACH_RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            throw error;
        }

        return data || {
            character_id: resolvedCharacterId,
            media_id: resolvedMediaId,
            role: resolvedRole,
            is_existing: false,
        };
    }

    async unlinkAndReapOrphan(characterIdOrObj, mediaIdArg, roleArg = null) {
        const parsed = resolvePairArgs(characterIdOrObj, mediaIdArg, "characterId", "character_id");
        const resolvedCharacterId = parsed.entityId;
        const resolvedMediaId = parsed.mediaId;
        const rawRole =
            characterIdOrObj && typeof characterIdOrObj === "object"
                ? (characterIdOrObj.role ?? null)
                : roleArg;
        const normalizedRole = rawRole ? normalizeRole(rawRole, null) : null;

        if (!resolvedCharacterId || !resolvedMediaId) {
            return {
                unlinked: false,
                is_orphan: false,
                storage_url: null,
                remaining_links: 0,
                reason: "missing_ids",
            };
        }

        if (this._isMemoryMode()) {
            const matchingIndices = [];
            for (let i = 0; i < memoryCharacterMedia.length; i++) {
                const row = memoryCharacterMedia[i];
                if (
                    row.character_id === resolvedCharacterId &&
                    row.media_id === resolvedMediaId &&
                    (!normalizedRole || row.role === normalizedRole)
                ) {
                    matchingIndices.push(i);
                }
            }

            if (matchingIndices.length === 0) {
                const currentRemaining = memoryCharacterMedia.filter((r) => r.media_id === resolvedMediaId).length;
                return {
                    unlinked: false,
                    is_orphan: false,
                    storage_url: null,
                    remaining_links: currentRemaining,
                    reason: "relation_not_found",
                };
            }

            for (let i = matchingIndices.length - 1; i >= 0; i--) {
                memoryCharacterMedia.splice(matchingIndices[i], 1);
            }

            const remaining = memoryCharacterMedia.filter((r) => r.media_id === resolvedMediaId).length;
            return {
                unlinked: true,
                is_orphan: remaining === 0,
                storage_url: null,
                remaining_links: remaining,
            };
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic media unlink RPC 'unlink_character_media_and_reap_orphan' is unavailable");
            unavailableErr.code = "RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data, error } = await client.rpc("unlink_character_media_and_reap_orphan", {
            p_character_id: resolvedCharacterId,
            p_media_id: resolvedMediaId,
            p_role: normalizedRole,
        });

        if (error) {
            if (isMissingRpcError(error, "unlink_character_media_and_reap_orphan")) {
                const unavailableErr = new Error("Atomic media unlink RPC 'unlink_character_media_and_reap_orphan' is unavailable");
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
            };
        }

        return {
            unlinked: Boolean(data.unlinked),
            is_orphan: Boolean(data.is_orphan),
            storage_url: data.storage_url || null,
            remaining_links: Number(data.remaining_links || 0),
            ...(data.reason ? { reason: data.reason } : {}),
        };
    }

    async countLinksForMedia(mediaId) {
        if (!mediaId) return 0;
        if (this._isMemoryMode()) {
            return memoryCharacterMedia.filter((row) => row.media_id === mediaId).length;
        }

        const { count, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("media_id", { count: "exact", head: true })
            .eq("media_id", mediaId);

        if (error) throw error;
        return count || 0;
    }
}

export const characterMediaRepository = new CharacterMediaRepository();
export default characterMediaRepository;
