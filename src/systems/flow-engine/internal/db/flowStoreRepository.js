/**
 * System 7: Flow Engine — Supabase `public.flows` Repository (Internal).
 *
 * Strictly confined under Rule R12 & Rule R21 (`internal/db/**`).
 * Loads the Supabase admin client lazily inside async methods so importing
 * `#flow-engine/tools` or calling `createFlowEngineSystem()` performs zero eager DB I/O.
 */
import { encodeCursor } from "#shared";
import { FlowValidationError } from "../errors.js";

const STRICT_ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|\+00:00)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUMMARY_COLUMNS = "id, user_id, trust, name, description, created_at, updated_at";
const FULL_COLUMNS = "id, user_id, trust, name, description, definition, created_at, updated_at";

function normalizeCursorTimestamp(raw) {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (STRICT_ISO_UTC_RE.test(trimmed)) return trimmed;
    const pgUtcNormalized = trimmed.replace(" ", "T").replace(/\+00$/, "+00:00");
    if (STRICT_ISO_UTC_RE.test(pgUtcNormalized)) return pgUtcNormalized;
  }
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return String(raw || "");
}

function assertValidTimestampCursor(cursor) {
  const safeT = typeof cursor?.t === "string" ? cursor.t.trim() : "";
  const safeId = typeof cursor?.id === "string" ? cursor.id.trim() : "";
  if (
    !cursor ||
    typeof cursor !== "object" ||
    Array.isArray(cursor) ||
    !STRICT_ISO_UTC_RE.test(safeT) ||
    Number.isNaN(Date.parse(safeT)) ||
    !UUID_RE.test(safeId)
  ) {
    throw new FlowValidationError("Invalid pagination cursor.", {
      code: "FLOW_INVALID_CURSOR",
      statusCode: 400,
    });
  }
  return { safeT, safeId };
}

export class SupabaseFlowStoreRepository {
  constructor(client = null) {
    this._client = client && typeof client.from === "function" ? client : null;
    this._clientPromise = null;
    this.tableName = "flows";
  }

  async _getClient() {
    if (this._client) return this._client;
    if (!this._clientPromise) {
      this._clientPromise = import("#shared/db/supabase.js")
        .then((mod) => {
          const resolved = mod.supabaseAdmin || mod.supabase;
          if (!resolved || typeof resolved.from !== "function") {
            throw new Error("Supabase flows client is not available");
          }
          this._client = resolved;
          return resolved;
        })
        .catch((err) => {
          this._clientPromise = null;
          throw err;
        });
    }
    return this._clientPromise;
  }

  async insertFlow({
    id,
    userId = null,
    trust = "user",
    name,
    description = null,
    definition,
    createdAt = null,
    updatedAt = null,
  }) {
    const db = await this._getClient();
    const payload = {
      id,
      user_id: trust === "platform" ? null : userId,
      trust,
      name,
      description,
      definition,
      ...(createdAt ? { created_at: createdAt } : {}),
      ...(updatedAt ? { updated_at: updatedAt } : {}),
    };
    const { data, error } = await db
      .from(this.tableName)
      .insert(payload)
      .select(FULL_COLUMNS)
      .single();

    if (error) {
      throw error;
    }
    return data;
  }

  async getFlowById(flowId) {
    if (typeof flowId !== "string" || !UUID_RE.test(flowId.trim())) {
      return null;
    }
    const db = await this._getClient();
    const { data, error } = await db
      .from(this.tableName)
      .select(FULL_COLUMNS)
      .eq("id", flowId.trim())
      .maybeSingle();

    if (error) {
      throw error;
    }
    return data || null;
  }

  async updateFlow({ flowId, userId = null, trust = "user", patch }) {
    if (typeof flowId !== "string" || !UUID_RE.test(flowId.trim())) {
      return null;
    }
    const db = await this._getClient();
    let query = db
      .from(this.tableName)
      .update(patch)
      .eq("id", flowId.trim())
      .eq("trust", trust);

    if (trust === "platform") {
      query = query.is("user_id", null);
    } else {
      query = query.eq("user_id", userId);
    }

    const { data, error } = await query.select(FULL_COLUMNS).maybeSingle();
    if (error) {
      throw error;
    }
    return data || null;
  }

  async listFlows({ userId = null, trust = "user", limit = 20, cursor = null }) {
    const db = await this._getClient();
    const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));

    let query = db
      .from(this.tableName)
      .select(SUMMARY_COLUMNS)
      .eq("trust", trust)
      .order("updated_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(safeLimit + 1);

    if (trust === "platform") {
      query = query.is("user_id", null);
    } else {
      query = query.eq("user_id", userId);
    }

    if (cursor) {
      const { safeT, safeId } = assertValidTimestampCursor(cursor);
      query = query.or(`updated_at.lt.${safeT},and(updated_at.eq.${safeT},id.lt.${safeId})`);
    }

    const { data, error } = await query;
    if (error) {
      throw error;
    }

    const rows = data || [];
    const hasMore = rows.length > safeLimit;
    const items = hasMore ? rows.slice(0, safeLimit) : rows;
    const last = items.length > 0 ? items[items.length - 1] : null;
    const nextCursor =
      hasMore && last
        ? encodeCursor({
            v: 1,
            t: normalizeCursorTimestamp(last.updated_at),
            id: last.id,
          })
        : null;

    return { items, nextCursor };
  }

  async deleteFlow({ flowId, userId = null, trust = "user" }) {
    if (typeof flowId !== "string" || !UUID_RE.test(flowId.trim())) {
      return false;
    }
    const db = await this._getClient();
    let query = db
      .from(this.tableName)
      .delete()
      .eq("id", flowId.trim())
      .eq("trust", trust);

    if (trust === "platform") {
      query = query.is("user_id", null);
    } else {
      query = query.eq("user_id", userId);
    }

    const { data, error } = await query.select("id");
    if (error) {
      throw error;
    }
    return Array.isArray(data) && data.length > 0;
  }
}
