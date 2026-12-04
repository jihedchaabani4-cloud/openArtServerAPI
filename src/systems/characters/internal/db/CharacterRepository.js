/**
 * System 6: Characters — Dedicated Database Repository (Internal)
 *
 * Interacts with the `characters` table (traits, persona, 3-view turnaround specs).
 * Isolated inside internal/db/ per Rule 6 and Rule 12.
 */
import { supabaseAdmin } from "./characterClient.js";

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class CharacterRepository {
    constructor() {
        this.tableName = "characters";
    }

    /**
     * Override: use service-role client so character writes bypass RLS.
     */
    client() {
        return supabaseAdmin;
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

    // ── CRUD operations ──────────────────────────────────────────────────────

    /**
     * Creates or updates a character record.
     * @param {Object} payload - Fields to upsert
     * @param {string} [conflictCol="id"] - Conflict target column
     */
    async upsert(payload, conflictCol = "id") {
        const { data, error } = await this.client()
            .from("characters")
            .upsert(payload, { onConflict: conflictCol })
            .select()
            .maybeSingle();
        if (error) throw error;
        return data;
    }

    /**
     * Finds a character by id OR legacy workflow_id (Phase 1 expand-contract dual lookup).
     * @param {string} id - Character id or legacy workflow_id
     */
    async findByCharacterId(id) {
        if (!id || !SAFE_ID_RE.test(String(id))) {
            return null;
        }
        const safeId = String(id);
        const { data, error } = await this.client()
            .from("characters")
            .select("*")
            .or(`id.eq.${safeId},workflow_id.eq.${safeId}`)
            .maybeSingle();
        if (error) throw error;
        return data;
    }

    /**
     * Lists all characters belonging to a project directly via `characters.project_id`.
     * @param {string} projectId
     */
    async findByProject(projectId) {
        if (!projectId || !SAFE_ID_RE.test(String(projectId))) {
            return [];
        }
        const { data, error } = await this.client()
            .from("characters")
            .select("*")
            .eq("project_id", String(projectId))
            .order("created_at", { ascending: false });
        if (error) throw error;
        return data || [];
    }

    /**
     * Updates character fields by id OR legacy workflow_id.
     * @param {string} id - Character id or legacy workflow_id
     * @param {Object} fields - Fields to patch
     */
    async updateCharacterFields(id, fields) {
        if (!id || !SAFE_ID_RE.test(String(id))) {
            return null;
        }
        const safeId = String(id);
        const { data, error } = await this.client()
            .from("characters")
            .update(fields)
            .or(`id.eq.${safeId},workflow_id.eq.${safeId}`)
            .select()
            .maybeSingle();
        if (error) throw error;
        return data;
    }

    async updateCharacter(id, fields) {
        return this.updateCharacterFields(id, fields);
    }

    /**
     * Deletes a character by id OR legacy workflow_id.
     * @param {string} id - Character id or legacy workflow_id
     */
    async deleteById(id) {
        if (!id || !SAFE_ID_RE.test(String(id))) {
            return;
        }
        const safeId = String(id);
        const { error } = await this.client()
            .from("characters")
            .delete()
            .or(`id.eq.${safeId},workflow_id.eq.${safeId}`);
        if (error) throw error;
    }

    async findByProjectOrWorkflowIds({ projectId, workflowIds = [] } = {}) {
        let query = this.client().from("characters").select("*");
        const safeProjectId = projectId && SAFE_ID_RE.test(String(projectId)) ? String(projectId) : null;
        const ids = Array.isArray(workflowIds)
            ? workflowIds.map((x) => String(x || "")).filter((x) => SAFE_ID_RE.test(x))
            : [];
        if (safeProjectId && ids.length > 0) {
            query = query.or(`project_id.eq.${safeProjectId},workflow_id.in.(${ids.join(",")})`);
        } else if (safeProjectId) {
            query = query.eq("project_id", safeProjectId);
        } else if (ids.length > 0) {
            query = query.in("workflow_id", ids);
        } else {
            return [];
        }
        const { data, error } = await query;
        if (error) throw error;
        return data || [];
    }
}

export const characterRepository = new CharacterRepository();
export default characterRepository;
