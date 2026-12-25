/**
 * System 7: Flow Engine — Supabase `public.flow_runs` Repository (Internal).
 *
 * Sole `#shared/db/supabase.js` importer inside `flow-engine` (Rule R12 & Rule R21).
 * Loads the Supabase client lazily inside async methods so importing `#flow-engine/tools`
 * or calling `createFlowEngineSystem()` causes zero eager DB I/O.
 */
import { encodeCursor } from "#shared";
import { FlowValidationError } from "../errors.js";

const STRICT_ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|\+00:00)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUMMARY_COLUMNS =
  "id, user_id, flow_id, status, total_cost_credits, error_summary, started_at, finished_at, created_at";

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

function extractConstraintName(error) {
  if (typeof error?.constraint === "string" && error.constraint.trim()) {
    return error.constraint.trim();
  }
  const combined = `${error?.message || ""} ${error?.details || ""}`;
  const match = combined.match(/unique constraint\s+"([^"]+)"/i);
  if (match?.[1]) return match[1];
  if (/idx_flow_runs_client_idem/i.test(combined) || /client_idempotency_key/i.test(combined)) {
    return "idx_flow_runs_client_idem";
  }
  return null;
}

export class SupabaseFlowRunRepository {
  constructor(client = null) {
    this._client = client && typeof client.from === "function" ? client : null;
    this._clientPromise = null;
    this.tableName = "flow_runs";
  }

  async _getClient() {
    if (this._client) return this._client;
    if (!this._clientPromise) {
      this._clientPromise = import("#shared/db/supabase.js")
        .then((mod) => {
          const resolved = mod.supabaseAdmin || mod.supabase;
          if (!resolved || typeof resolved.from !== "function") {
            throw new Error("Supabase flow_runs client is not available");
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

  async insertRun({
    id,
    userId,
    flowId = null,
    clientIdempotencyKey = null,
    status = "pending",
    startedAt = null,
    createdAt = null,
  }) {
    const db = await this._getClient();
    const payload = {
      id,
      user_id: userId,
      flow_id: flowId,
      client_idempotency_key: clientIdempotencyKey,
      status,
      total_cost_credits: 0,
      final_output: null,
      node_summaries: {},
      error_summary: null,
      started_at: startedAt,
      finished_at: null,
      ...(createdAt ? { created_at: createdAt } : {}),
    };

    const { data, error } = await db
      .from(this.tableName)
      .insert(payload)
      .select()
      .single();

    if (error) {
      if (String(error.code) === "23505") {
        const dupErr = new Error(error.message || "Duplicate flow run idempotency key");
        dupErr.code = "23505";
        dupErr.constraint = extractConstraintName(error);
        dupErr.details = error.details || null;
        dupErr.cause = error;
        throw dupErr;
      }
      throw error;
    }

    return data;
  }

  async markRunning({ runId, userId, flowId = null, startedAt, clientIdempotencyKey = null }) {
    const db = await this._getClient();
    const { data, error } = await db
      .from(this.tableName)
      .update({
        status: "running",
        started_at: startedAt,
      })
      .eq("id", runId)
      .eq("status", "pending")
      .select()
      .maybeSingle();

    if (error) throw error;
    if (data) return data;

    // If intake insert failed transiently earlier, insert the running row now.
    const existing = await this.findById({ userId, runId });
    if (existing) return existing;

    return this.insertRun({
      id: runId,
      userId,
      flowId,
      clientIdempotencyKey,
      status: "running",
      startedAt,
      createdAt: startedAt,
    });
  }

  async updateNodeSummary({ runId, nodeId, summary }) {
    const db = await this._getClient();
    const { data: current, error: readErr } = await db
      .from(this.tableName)
      .select("node_summaries")
      .eq("id", runId)
      .maybeSingle();

    if (readErr) throw readErr;
    if (!current) return null;

    const existingSummaries =
      current.node_summaries && typeof current.node_summaries === "object" && !Array.isArray(current.node_summaries)
        ? current.node_summaries
        : {};
    const nextSummaries = {
      ...existingSummaries,
      [nodeId]: summary,
    };

    const { data, error: writeErr } = await db
      .from(this.tableName)
      .update({ node_summaries: nextSummaries })
      .eq("id", runId)
      .select("id")
      .maybeSingle();

    if (writeErr) throw writeErr;
    return data;
  }

  async finalizeRun({
    runId,
    status,
    finalOutput = null,
    totalCostCredits = 0,
    errorSummary = null,
    finishedAt,
    clearIdempotencyKey = false,
  }) {
    const db = await this._getClient();
    const updatePayload = {
      status,
      final_output: finalOutput,
      total_cost_credits: Number(totalCostCredits || 0),
      error_summary: errorSummary,
      finished_at: finishedAt,
      ...(clearIdempotencyKey === true ? { client_idempotency_key: null } : {}),
    };

    const { data, error } = await db
      .from(this.tableName)
      .update(updatePayload)
      .eq("id", runId)
      .in("status", ["pending", "running"])
      .select()
      .maybeSingle();

    if (error) throw error;
    return data || null;
  }

  async markStuckRunningAsFailed({ cutoffIso, finishedAt, errorSummary }) {
    const db = await this._getClient();
    const { data, error } = await db
      .from(this.tableName)
      .update({
        status: "failed",
        finished_at: finishedAt,
        error_summary: errorSummary,
      })
      .eq("status", "running")
      .lt("started_at", cutoffIso)
      .select("id");

    if (error) throw error;
    return { runIds: (data || []).map((row) => row.id) };
  }

  async findById({ userId, runId }) {
    if (!userId || !runId || !UUID_RE.test(String(runId))) return null;
    const db = await this._getClient();
    const { data, error } = await db
      .from(this.tableName)
      .select("*")
      .eq("id", runId)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      if (String(error?.code) === "22P02") return null;
      throw error;
    }
    if (!data || data.user_id !== userId) return null;
    return data;
  }

  async findByIdempotencyKey({ userId, clientIdempotencyKey }) {
    if (!userId || clientIdempotencyKey == null) return null;
    const db = await this._getClient();
    const { data, error } = await db
      .from(this.tableName)
      .select("*")
      .eq("user_id", userId)
      .eq("client_idempotency_key", clientIdempotencyKey)
      .maybeSingle();

    if (error) throw error;
    if (!data || data.user_id !== userId) return null;
    return data;
  }

  async listByUser({ userId, cursor = null, limit = 20 }) {
    if (!userId) return { items: [], nextCursor: null, hasMore: false };
    const db = await this._getClient();
    const safeLimit = Number.isInteger(Number(limit))
      ? Math.max(1, Math.min(100, Number(limit)))
      : 20;

    let query = db
      .from(this.tableName)
      .select(SUMMARY_COLUMNS)
      .eq("user_id", userId);

    if (cursor !== null && cursor !== undefined) {
      const { safeT, safeId } = assertValidTimestampCursor(cursor);
      query = query.or(`created_at.lt.${safeT},and(created_at.eq.${safeT},id.lt.${safeId})`);
    }

    query = query
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(safeLimit + 1);

    const { data, error } = await query;
    if (error) throw error;

    const rows = data || [];
    const hasMore = rows.length > safeLimit;
    const items = hasMore ? rows.slice(0, safeLimit) : rows;
    const last = hasMore && items.length > 0 ? items[items.length - 1] : null;
    const nextCursor =
      last && last.created_at && last.id
        ? encodeCursor({
            v: 1,
            t: normalizeCursorTimestamp(last.created_at),
            id: last.id,
          })
        : null;

    return { items, nextCursor, hasMore };
  }

  async deleteById({ userId = null, runId }) {
    if (!runId || !UUID_RE.test(String(runId))) return { deleted: false, status: null };
    const db = await this._getClient();
    let query = db
      .from(this.tableName)
      .delete()
      .eq("id", runId)
      .in("status", ["completed", "failed"]);

    if (userId) {
      query = query.eq("user_id", userId);
    }

    const { data, error } = await query.select("id, status").maybeSingle();
    if (error) {
      if (String(error?.code) === "22P02") return { deleted: false, status: null };
      throw error;
    }
    return {
      deleted: Boolean(data),
      status: data?.status ?? null,
    };
  }

  async deleteTerminalOlderThan({ olderThan }) {
    const db = await this._getClient();
    const { data, error } = await db
      .from(this.tableName)
      .delete()
      .in("status", ["completed", "failed"])
      .lt("created_at", olderThan)
      .select("id");

    if (error) throw error;
    return { deletedCount: (data || []).length };
  }
}

export default SupabaseFlowRunRepository;
