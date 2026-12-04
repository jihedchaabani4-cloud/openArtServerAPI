import { supabase, supabaseAdmin } from "./mediaClient.js";
import { inferWorkflowMediaRole } from "./workflowMediaRole.js";
import { formatWorkflowReferenceQuotaMessage, MediaError } from "../errors.js";
import { envConfig } from "#shared";

const memoryWorkflowMedia = [];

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
        memoryWorkflowMedia.length = 0;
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
        memoryWorkflowMedia.length = 0;
    }

    static getMemoryStore() {
        return memoryWorkflowMedia;
    }

    constructor() {
        this.tableName = "workflow_media";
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
        return data;
    }

    async updateFields(id, fields) {
        const { data, error } = await this.client().from(this.tableName).update(fields).eq("id", id).select().single();
        if (error) throw error;
        return data;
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

    /**
     * Link one media row to one workflow with a semantic role.
     * Repository owns only persistence; services own authorization and project checks.
     */
    async linkMedia({
        workflowId,
        workflow_id,
        mediaId,
        media_id,
        role,
        stepId,
        step_id,
        workflowType,
        workflow_type,
        is_primary,
        isPrimary,
        metadata,
    }) {
        const resolvedWorkflowId = workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedWorkflowId || !resolvedMediaId) return null;

        const resolvedRole = inferWorkflowMediaRole({ role, stepId, step_id, workflowType, workflow_type });
        const hasExplicitPrimary = is_primary !== undefined || isPrimary !== undefined;
        const resolvedIsPrimary = Boolean(is_primary ?? isPrimary ?? false);
        const hasExplicitMetadata = metadata !== undefined && metadata !== null && typeof metadata === "object";
        const resolvedMetadata = hasExplicitMetadata ? metadata : {};

        if (this._isMemoryMode()) {
            const idx = memoryWorkflowMedia.findIndex(
                (m) => m.workflow_id === resolvedWorkflowId && m.media_id === resolvedMediaId && m.role === resolvedRole
            );
            if (idx >= 0 && !hasExplicitPrimary) {
                const existing = memoryWorkflowMedia[idx];
                const preserved = {
                    ...existing,
                    metadata: hasExplicitMetadata ? resolvedMetadata : (existing.metadata || {}),
                };
                memoryWorkflowMedia[idx] = preserved;
                return preserved;
            }
            const hasExistingPrimary = memoryWorkflowMedia.some(
                (m) => m.workflow_id === resolvedWorkflowId && m.media_id !== resolvedMediaId && m.is_primary === true
            );
            const actualIsPrimary = resolvedIsPrimary && !hasExistingPrimary;
            const row = {
                workflow_id: resolvedWorkflowId,
                media_id: resolvedMediaId,
                role: resolvedRole,
                is_primary: actualIsPrimary,
                metadata: resolvedMetadata,
                created_at: new Date().toISOString(),
            };
            if (idx >= 0) {
                memoryWorkflowMedia[idx] = row;
            } else {
                memoryWorkflowMedia.push(row);
            }
            return row;
        }

        const client = this._getClientOrThrow();
        if (resolvedIsPrimary) {
            await client
                .from(this.tableName)
                .update({ is_primary: false })
                .eq("workflow_id", resolvedWorkflowId)
                .eq("is_primary", true)
                .neq("media_id", resolvedMediaId);
        }

        if (!hasExplicitPrimary) {
            const upsertQuery = client
                .from(this.tableName)
                .upsert(
                    {
                        workflow_id: resolvedWorkflowId,
                        media_id: resolvedMediaId,
                        role: resolvedRole,
                        is_primary: false,
                        metadata: resolvedMetadata,
                    },
                    { onConflict: "workflow_id,media_id,role", ignoreDuplicates: true }
                )
                .select();

            const { data, error } =
                typeof upsertQuery.maybeSingle === "function"
                    ? await upsertQuery.maybeSingle()
                    : await upsertQuery;
            if (error) throw error;

            const inserted = Array.isArray(data) ? data[0] : data;
            if (inserted) return inserted;

            const { data: existing, error: fetchErr } = await client
                .from(this.tableName)
                .select("*")
                .eq("workflow_id", resolvedWorkflowId)
                .eq("media_id", resolvedMediaId)
                .eq("role", resolvedRole)
                .maybeSingle();
            if (fetchErr) throw fetchErr;
            return existing || {
                workflow_id: resolvedWorkflowId,
                media_id: resolvedMediaId,
                role: resolvedRole,
            };
        }

        const { data, error } = await client
            .from(this.tableName)
            .upsert({
                workflow_id: resolvedWorkflowId,
                media_id: resolvedMediaId,
                role: resolvedRole,
                is_primary: resolvedIsPrimary,
                metadata: resolvedMetadata,
            }, { onConflict: "workflow_id,media_id,role" })
            .select()
            .single();
        if (error) throw error;
        return data;
    }

    async createMediaInWorkflow(params = {}) {
        return this.linkMedia(params);
    }

    /**
     * Atomically attach an existing media item to a workflow without domain-specific quota enforcement.
     * Coordinates with concurrent unlink and orphan-reaping using row-level locking.
     */
    async attachMedia({
        workflowId,
        workflow_id,
        mediaId,
        media_id,
        role = "detail",
        maxAllowed = null,
        autoPrimary = true,
    } = {}) {
        return this.attachReferenceMedia({
            workflowId,
            workflow_id,
            mediaId,
            media_id,
            role,
            maxAllowed,
            autoPrimary,
        });
    }

    /**
     * Atomically attach a reference media item to a workflow.
     * Invokes the atomic RPC attach_workflow_reference_media to lock the media row FOR KEY SHARE
     * and serialize attachments on the workflow, enforcing the maximum reference quota.
     */
    async attachReferenceMedia({
        workflowId,
        workflow_id,
        mediaId,
        media_id,
        role = "detail",
        maxAllowed = null,
        autoPrimary = true,
    } = {}) {
        const resolvedWorkflowId = workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedWorkflowId || !resolvedMediaId) return null;

        const resolvedRole = inferWorkflowMediaRole({ role });

        if (this._isMemoryMode()) {
            const currentRelations = memoryWorkflowMedia.filter(
                (m) => m.workflow_id === resolvedWorkflowId && m.role === resolvedRole
            );
            const existingRelation = currentRelations.find((m) => m.media_id === resolvedMediaId);
            const exists = Boolean(existingRelation);

            const hasQuota = maxAllowed !== null && maxAllowed !== undefined;
            if (hasQuota && !exists && currentRelations.length >= maxAllowed) {
                const err = new Error(formatWorkflowReferenceQuotaMessage(maxAllowed, currentRelations.length));
                err.code = "23514";
                err.statusCode = 400;
                throw err;
            }

            if (!exists) {
                const autoPrimaryEffective = autoPrimary === undefined || autoPrimary === null ? true : Boolean(autoPrimary);
                let shouldBePrimary = false;
                if (autoPrimaryEffective) {
                    const hasPrimary = memoryWorkflowMedia.some(
                        (m) => m.workflow_id === resolvedWorkflowId && m.is_primary === true
                    );
                    shouldBePrimary = !hasPrimary;
                }
                const row = {
                    workflow_id: resolvedWorkflowId,
                    media_id: resolvedMediaId,
                    role: resolvedRole,
                    is_primary: shouldBePrimary,
                    metadata: {},
                    created_at: new Date().toISOString(),
                };
                memoryWorkflowMedia.push(row);

                return {
                    workflow_id: resolvedWorkflowId,
                    media_id: resolvedMediaId,
                    role: resolvedRole,
                    is_primary: shouldBePrimary,
                    current_count: currentRelations.length + 1,
                    max_allowed: maxAllowed,
                    is_existing: false,
                };
            }

            return {
                workflow_id: resolvedWorkflowId,
                media_id: resolvedMediaId,
                role: resolvedRole,
                is_primary: Boolean(existingRelation.is_primary),
                current_count: currentRelations.length,
                max_allowed: maxAllowed,
                is_existing: true,
            };
        }

        const client = this._getClientOrThrow();
        if (typeof client.rpc !== "function") {
            // Client has no RPC capability — fail closed; linkMedia bypasses locking protocol
            const unavailableErr = new Error("Atomic media attach RPC 'attach_workflow_reference_media' is unavailable");
            unavailableErr.code = "ATTACH_RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const rpcParams = {
            p_workflow_id: resolvedWorkflowId,
            p_media_id: resolvedMediaId,
            p_role: resolvedRole,
            p_max_allowed: maxAllowed,
        };
        if (autoPrimary === false) {
            rpcParams.p_auto_primary = false;
        }

        const { data, error } = await client.rpc("attach_workflow_reference_media", rpcParams);
        if (!error && data) {
            return data;
        }
        if (error) {
            // Strict classification: ONLY PostgreSQL 42883 or PostgREST PGRST202 for this specific function
            const isMissingFunction = error.code === "42883"
                || (typeof error.message === "string" && (
                    error.message.includes("attach_workflow_reference_media") &&
                    (error.message.includes("Could not find the function") || error.message.includes("does not exist"))
                ));
            if (isMissingFunction) {
                // Fail closed — a linkMedia() fallback would bypass the FOR KEY SHARE locking protocol
                const unavailableErr = new Error("Atomic media attach RPC 'attach_workflow_reference_media' is unavailable");
                unavailableErr.code = "ATTACH_RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            // Any other database/schema error (e.g. 42703 undefined_column) must propagate
            throw error;
        }

        // RPC returned success but data was falsy — treat as attach success without a full record
        return { workflow_id: resolvedWorkflowId, media_id: resolvedMediaId, role: resolvedRole };
    }

    async setPrimaryMedia({ workflowId, workflow_id, mediaId, media_id }) {
        const resolvedWorkflowId = workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedWorkflowId || !resolvedMediaId) return null;

        if (this._isMemoryMode()) {
            let found = false;
            for (const item of memoryWorkflowMedia) {
                if (item.workflow_id === resolvedWorkflowId) {
                    if (item.media_id === resolvedMediaId) {
                        item.is_primary = true;
                        found = true;
                    } else {
                        item.is_primary = false;
                    }
                }
            }
            if (!found) {
                const newRow = {
                    workflow_id: resolvedWorkflowId,
                    media_id: resolvedMediaId,
                    role: "output",
                    is_primary: true,
                    metadata: {},
                    created_at: new Date().toISOString(),
                };
                memoryWorkflowMedia.push(newRow);
                return newRow;
            }
            return {
                workflow_id: resolvedWorkflowId,
                media_id: resolvedMediaId,
                is_primary: true,
            };
        }

        const client = this._getClientOrThrow();

        if (typeof client.rpc !== "function") {
            const unavailableErr = new Error("Atomic primary media switch RPC 'set_workflow_primary_media' is unavailable");
            unavailableErr.code = "RPC_UNAVAILABLE";
            unavailableErr.statusCode = 503;
            throw unavailableErr;
        }

        const { data: rpcData, error: rpcErr } = await client.rpc("set_workflow_primary_media", {
            p_workflow_id: resolvedWorkflowId,
            p_media_id: resolvedMediaId,
        });
        if (!rpcErr && rpcData) {
            return rpcData;
        }
        if (rpcErr) {
            const isMissingFunction = rpcErr.code === "42883"
                || rpcErr.message?.includes("function")
                || rpcErr.message?.includes("does not exist");
            if (isMissingFunction) {
                const unavailableErr = new Error("Atomic primary media switch RPC 'set_workflow_primary_media' is unavailable");
                unavailableErr.code = "RPC_UNAVAILABLE";
                unavailableErr.statusCode = 503;
                throw unavailableErr;
            }
            throw rpcErr;
        }
        return { workflow_id: resolvedWorkflowId, media_id: resolvedMediaId, is_primary: true };
    }

    /**
     * Atomically claims the primary media slot if and only if no primary media exists.
     * Guarantees "first successful attachment wins" without replacing an established Cover.
     */
    async setPrimaryMediaIfNone({ workflowId, workflow_id, mediaId, media_id }) {
        const resolvedWorkflowId = workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedWorkflowId || !resolvedMediaId) return false;

        if (this._isMemoryMode()) {
            const hasPrimary = memoryWorkflowMedia.some(
                (m) => m.workflow_id === resolvedWorkflowId && m.is_primary === true
            );
            if (hasPrimary) return false;

            const target = memoryWorkflowMedia.find(
                (m) => m.workflow_id === resolvedWorkflowId && m.media_id === resolvedMediaId
            );
            if (target) {
                target.is_primary = true;
                return true;
            }
            return false;
        }

        const client = this._getClientOrThrow();

        // Preferred atomic path: RPC in single transaction with row locking
        if (typeof client.rpc === "function") {
            try {
                const { data: rpcData, error: rpcErr } = await client.rpc("set_workflow_primary_media_if_none", {
                    p_workflow_id: resolvedWorkflowId,
                    p_media_id: resolvedMediaId,
                });
                if (!rpcErr && rpcData) {
                    return Boolean(rpcData.is_primary ?? rpcData.established);
                }
            } catch (_) {}
        }

        // Database client fallback: verify no primary currently exists
        const existingPrimary = await this.getPrimaryMedia(resolvedWorkflowId);
        if (existingPrimary) {
            return false;
        }

        try {
            const { data, error } = await client
                .from(this.tableName)
                .update({ is_primary: true })
                .eq("workflow_id", resolvedWorkflowId)
                .eq("media_id", resolvedMediaId)
                .select()
                .maybeSingle();

            if (error) {
                if (error.code === "23505") return false;
                throw error;
            }
            return Boolean(data);
        } catch (err) {
            if (err.code === "23505" || err.message?.includes("idx_workflow_media_single_primary")) {
                return false;
            }
            throw err;
        }
    }

    async clearPrimaryMedia({ workflowId, workflow_id }) {
        const resolvedWorkflowId = workflowId || workflow_id;
        if (!resolvedWorkflowId) return;

        if (this._isMemoryMode()) {
            for (const item of memoryWorkflowMedia) {
                if (item.workflow_id === resolvedWorkflowId) {
                    item.is_primary = false;
                }
            }
            return;
        }

        const { error } = await this._getClientOrThrow()
            .from(this.tableName)
            .update({ is_primary: false })
            .eq("workflow_id", resolvedWorkflowId)
            .eq("is_primary", true);

        if (error) throw error;
    }

    async getPrimaryMedia(workflowId) {
        if (!workflowId) return null;
        if (this._isMemoryMode()) {
            const found = memoryWorkflowMedia.find(
                (m) => m.workflow_id === workflowId && m.is_primary === true
            );
            return found || null;
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                workflow_id,
                media_id,
                role,
                is_primary,
                metadata,
                created_at,
                media:media_id (*)
            `)
            .eq("workflow_id", workflowId)
            .eq("is_primary", true)
            .limit(1)
            .maybeSingle();

        if (error) throw error;
        if (!data) return null;
        const media = Array.isArray(data.media) ? data.media[0] : data.media;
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
            workflow_id: data.workflow_id,
            workflowId: data.workflow_id,
            role: data.role,
            mediaRole: data.role,
            is_primary: true,
            isPrimary: true,
            metadata: data.metadata || {},
            workflow_media_created_at: data.created_at,
        };
    }

    async linkMany({ workflowId, workflow_id, mediaIds = [], role, stepId, step_id, workflowType, workflow_type }) {
        const resolvedWorkflowId = workflowId || workflow_id;
        const ids = Array.isArray(mediaIds) ? mediaIds.filter(Boolean) : [];
        if (!resolvedWorkflowId || ids.length === 0) return [];

        const resolvedRole = inferWorkflowMediaRole({ role, stepId, step_id, workflowType, workflow_type });
        const rows = ids.map((mediaId) => ({
            workflow_id: resolvedWorkflowId,
            media_id: mediaId,
            role: resolvedRole,
            is_primary: false,
            metadata: {},
        }));

        if (this._isMemoryMode()) {
            return rows.map((r) => {
                const idx = memoryWorkflowMedia.findIndex(
                    (m) => m.workflow_id === r.workflow_id && m.media_id === r.media_id && m.role === r.role
                );
                const row = { ...r, created_at: new Date().toISOString() };
                if (idx >= 0) memoryWorkflowMedia[idx] = row;
                else memoryWorkflowMedia.push(row);
                return row;
            });
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .upsert(rows, { onConflict: "workflow_id,media_id,role" })
            .select();
        if (error) throw error;
        return data || [];
    }

    async findByWorkflow(workflowId) {
        if (!workflowId) return [];
        if (this._isMemoryMode()) {
            return memoryWorkflowMedia
                .filter((m) => m.workflow_id === workflowId)
                .map((row) => ({
                    id: row.media_id,
                    media_id: row.media_id,
                    workflow_id: row.workflow_id,
                    workflowId: row.workflow_id,
                    role: row.role,
                    mediaRole: row.role,
                    is_primary: Boolean(row.is_primary),
                    isPrimary: Boolean(row.is_primary),
                    metadata: row.metadata || {},
                    workflow_media_created_at: row.created_at,
                }));
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                workflow_id,
                media_id,
                role,
                is_primary,
                metadata,
                created_at,
                media:media_id (*)
            `)
            .eq("workflow_id", workflowId)
            .order("created_at", { ascending: true });
        if (error) throw error;
        return (data || []).map((row) => {
            const mediaMeta = row.media?.metadata && typeof row.media.metadata === "object" ? row.media.metadata : {};
            return {
                ...(row.media || {}),
                width: row.media?.width !== undefined ? row.media.width : (mediaMeta.width ?? null),
                height: row.media?.height !== undefined ? row.media.height : (mediaMeta.height ?? null),
                ...(row.media?.duration_ms === undefined && mediaMeta.duration_ms !== undefined ? { duration_ms: mediaMeta.duration_ms } : {}),
                ...(row.media?.fps === undefined && mediaMeta.fps !== undefined ? { fps: mediaMeta.fps } : {}),
                ...(row.media?.has_audio === undefined && mediaMeta.has_audio !== undefined ? { has_audio: mediaMeta.has_audio } : {}),
                ...(row.media?.codec === undefined && mediaMeta.codec !== undefined ? { codec: mediaMeta.codec } : {}),
                ...(row.media?.thumbnail_url === undefined && mediaMeta.thumbnail_url !== undefined ? { thumbnail_url: mediaMeta.thumbnail_url } : {}),
                mediaMetadata: mediaMeta,
                id: row.media?.id || row.media_id,
                media_id: row.media_id,
                workflow_id: row.workflow_id,
                workflowId: row.workflow_id,
                role: row.role,
                mediaRole: row.role,
                is_primary: Boolean(row.is_primary),
                isPrimary: Boolean(row.is_primary),
                metadata: row.metadata || {},
                workflow_media_created_at: row.created_at,
            };
        });
    }

    async findByWorkflowIds(workflowIds = []) {
        const ids = Array.isArray(workflowIds) ? [...new Set(workflowIds.filter(Boolean))] : [];
        if (ids.length === 0) return [];
        if (this._isMemoryMode()) {
            return memoryWorkflowMedia
                .filter((m) => ids.includes(m.workflow_id))
                .map((row) => ({
                    id: row.media_id,
                    media_id: row.media_id,
                    workflow_id: row.workflow_id,
                    workflowId: row.workflow_id,
                    role: row.role,
                    mediaRole: row.role,
                    is_primary: Boolean(row.is_primary),
                    isPrimary: Boolean(row.is_primary),
                    metadata: row.metadata || {},
                    workflow_media_created_at: row.created_at,
                }));
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select(`
                workflow_id,
                media_id,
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
            .in("workflow_id", ids)
            .order("created_at", { ascending: true });
        if (error) throw error;
        return (data || [])
            .map((row) => {
                const media = Array.isArray(row.media) ? row.media[0] : row.media;
                if (!media) return null;
                const mediaMeta = media.metadata && typeof media.metadata === "object" ? media.metadata : {};
                return {
                    ...media,
                    width: media.width !== undefined ? media.width : (mediaMeta.width ?? null),
                    height: media.height !== undefined ? media.height : (mediaMeta.height ?? null),
                    ...(media.duration_ms === undefined && mediaMeta.duration_ms !== undefined ? { duration_ms: mediaMeta.duration_ms } : {}),
                    ...(media.fps === undefined && mediaMeta.fps !== undefined ? { fps: mediaMeta.fps } : {}),
                    ...(media.has_audio === undefined && mediaMeta.has_audio !== undefined ? { has_audio: mediaMeta.has_audio } : {}),
                    ...(media.codec === undefined && mediaMeta.codec !== undefined ? { codec: mediaMeta.codec } : {}),
                    ...(media.thumbnail_url === undefined && mediaMeta.thumbnail_url !== undefined ? { thumbnail_url: mediaMeta.thumbnail_url } : {}),
                    mediaMetadata: mediaMeta,
                    id: media.id || row.media_id,
                    media_id: row.media_id,
                    mediaId: row.media_id,
                    workflow_id: row.workflow_id,
                    workflowId: row.workflow_id,
                    role: row.role,
                    mediaRole: row.role,
                    is_primary: Boolean(row.is_primary),
                    isPrimary: Boolean(row.is_primary),
                    metadata: row.metadata || {},
                    workflow_media_created_at: row.created_at,
                };
            })
            .filter(Boolean);
    }

    async findRelationsByWorkflowIds(workflowIds = []) {
        const ids = Array.isArray(workflowIds) ? [...new Set(workflowIds.filter(Boolean))] : [];
        if (ids.length === 0) return [];
        if (this._isMemoryMode()) {
            return memoryWorkflowMedia
                .filter((m) => ids.includes(m.workflow_id))
                .map((r) => ({
                    workflow_id: r.workflow_id,
                    media_id: r.media_id,
                    role: r.role,
                    is_primary: Boolean(r.is_primary),
                    metadata: r.metadata || {},
                    created_at: r.created_at,
                }));
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("workflow_id, media_id, role, is_primary, metadata, created_at")
            .in("workflow_id", ids);
        if (error) throw error;
        return data || [];
    }

    /**
     * Batch-fetches lightweight media status records grouped by workflow ID in a single query.
     *
     * @param {string[]} workflowIds
     * @returns {Promise<Map<string, Array<{ id: string, status: string|null, url: string|null }>>>}
     */
    async findMediaStatusesByWorkflowIds(workflowIds = []) {
        const ids = Array.isArray(workflowIds) ? [...new Set(workflowIds.filter(Boolean))] : [];
        const grouped = new Map(ids.map((wfId) => [wfId, []]));
        if (ids.length === 0) return grouped;

        if (this._isMemoryMode()) {
            const seenByWorkflow = new Map();
            for (const row of memoryWorkflowMedia) {
                if (!grouped.has(row.workflow_id)) continue;
                let seen = seenByWorkflow.get(row.workflow_id);
                if (!seen) {
                    seen = new Set();
                    seenByWorkflow.set(row.workflow_id, seen);
                }
                if (seen.has(row.media_id)) continue;
                seen.add(row.media_id);
                grouped.get(row.workflow_id).push({
                    id: row.media_id,
                    status: row.status ?? null,
                    url: row.url ?? null,
                });
            }
            return grouped;
        }

        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("workflow_id, media_id, media:media_id (id, status, url)")
            .in("workflow_id", ids);
        if (error) throw error;

        const seenByWorkflow = new Map();
        for (const row of data || []) {
            const media = Array.isArray(row.media) ? row.media[0] : row.media;
            if (!media) continue;
            const wfId = row.workflow_id;
            const mediaId = media.id || row.media_id;
            if (!wfId || !mediaId) continue;

            if (!grouped.has(wfId)) grouped.set(wfId, []);
            let seen = seenByWorkflow.get(wfId);
            if (!seen) {
                seen = new Set();
                seenByWorkflow.set(wfId, seen);
            }
            if (seen.has(mediaId)) continue;
            seen.add(mediaId);

            grouped.get(wfId).push({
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
            return memoryWorkflowMedia
                .filter((m) => m.media_id === mediaId)
                .map((r) => ({
                    workflow_id: r.workflow_id,
                    media_id: r.media_id,
                    role: r.role,
                    created_at: r.created_at,
                }));
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("workflow_id, media_id, role, created_at")
            .eq("media_id", mediaId)
            .order("created_at", { ascending: true });
        if (error) throw error;
        return data || [];
    }

    async isMediaLinkedToWorkflow({ workflowId, workflow_id, mediaId, media_id }) {
        const resolvedWorkflowId = workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedWorkflowId || !resolvedMediaId) return false;
        if (this._isMemoryMode()) {
            return memoryWorkflowMedia.some(
                (m) => m.workflow_id === resolvedWorkflowId && m.media_id === resolvedMediaId
            );
        }
        const { data, error } = await this._getClientOrThrow()
            .from(this.tableName)
            .select("workflow_id")
            .eq("workflow_id", resolvedWorkflowId)
            .eq("media_id", resolvedMediaId)
            .limit(1);
        if (error) throw error;
        return (data || []).length > 0;
    }

    async unlink({ workflowId, workflow_id, mediaId, media_id, role = null } = {}) {
        const resolvedWorkflowId = workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedWorkflowId && !resolvedMediaId) return;

        const normalizedRole = role ? inferWorkflowMediaRole({ role }) : null;

        if (this._isMemoryMode()) {
            for (let i = memoryWorkflowMedia.length - 1; i >= 0; i--) {
                const item = memoryWorkflowMedia[i];
                const matchesWf = !resolvedWorkflowId || item.workflow_id === resolvedWorkflowId;
                const matchesMedia = !resolvedMediaId || item.media_id === resolvedMediaId;
                const matchesRole = !normalizedRole || item.role === normalizedRole;
                if (matchesWf && matchesMedia && matchesRole) {
                    memoryWorkflowMedia.splice(i, 1);
                }
            }
            return;
        }

        let query = this._getClientOrThrow()
            .from(this.tableName)
            .delete();

        if (resolvedWorkflowId) query = query.eq("workflow_id", resolvedWorkflowId);
        if (resolvedMediaId) query = query.eq("media_id", resolvedMediaId);
        if (normalizedRole) query = query.eq("role", normalizedRole);

        const { error } = await query;
        if (error) throw error;
    }

    async unlinkByWorkflow(workflowId) {
        if (!workflowId) return;
        return this.unlink({ workflowId });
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
        { workflowOnly = false, characterMediaRepo = null, elementMediaRepo = null } = {}
    ) {
        if (!mediaId) return 0;
        if (this._isMemoryMode()) {
            let total = memoryWorkflowMedia.filter((m) => m.media_id === mediaId).length;
            if (!workflowOnly) {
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

        if (!workflowOnly) {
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
     * Atomically unlink a workflow_media relation and evaluate/reap orphan media in a single transaction.
     * Uses row-level lock (FOR UPDATE) in PostgreSQL to serialize against concurrent attachments.
     *
     * Returns: { unlinked: boolean, is_orphan: boolean, storage_url: string|null, remaining_links: number, was_primary: boolean }
     */
    async unlinkAndReapOrphan({
        workflowId,
        workflow_id,
        mediaId,
        media_id,
        role = null,
        characterMediaRepo = null,
        elementMediaRepo = null,
    } = {}) {
        const resolvedWorkflowId = workflowId || workflow_id;
        const resolvedMediaId = mediaId || media_id;
        if (!resolvedWorkflowId || !resolvedMediaId) {
            return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: 0, reason: "missing_ids" };
        }

        const normalizedRole = role ? inferWorkflowMediaRole({ role }) : null;

        if (this._isMemoryMode()) {
            const matchingIndices = [];
            let wasPrimary = false;
            for (let i = 0; i < memoryWorkflowMedia.length; i++) {
                const m = memoryWorkflowMedia[i];
                if (
                    m.workflow_id === resolvedWorkflowId &&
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
                memoryWorkflowMedia.splice(matchingIndices[i], 1);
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

        // 1. Preferred atomic path: RPC in single transaction with row locking
        if (typeof client.rpc === "function") {
            const { data, error } = await client.rpc("unlink_workflow_media_and_reap_orphan", {
                p_workflow_id: resolvedWorkflowId,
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
                // Strict classification: ONLY PostgreSQL 42883 or specific PostgREST missing function error
                const isMissingFunction = error.code === "42883"
                    || (typeof error.message === "string" && (
                        error.message.includes("unlink_workflow_media_and_reap_orphan") &&
                        (error.message.includes("Could not find the function") || error.message.includes("does not exist"))
                    ));
                if (isMissingFunction) {
                    const unavailableErr = new Error("Atomic media unlink RPC 'unlink_workflow_media_and_reap_orphan' is unavailable");
                    unavailableErr.code = "RPC_UNAVAILABLE";
                    unavailableErr.statusCode = 503;
                    throw unavailableErr;
                }
                // Any other database/schema error (e.g. 42703 undefined_column, 42P01 undefined_table) must propagate
                throw error;
            }
        }

        // If atomic RPC is not callable on database client, fail closed (never authorize storage delete sequentially)
        const unavailableErr = new Error("Atomic media unlink RPC 'unlink_workflow_media_and_reap_orphan' is unavailable");
        unavailableErr.code = "RPC_UNAVAILABLE";
        unavailableErr.statusCode = 503;
        throw unavailableErr;
    }
}
