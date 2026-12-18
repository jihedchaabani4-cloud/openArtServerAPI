/**
 * System 1: Generation & Workflows — Generations Database Repository (Internal)
 *
 * Exclusive persistence owner of `public.generations` (Rule R12: Supabase isolated
 * strictly inside `internal/db/`).
 */
import { encodeCursor, ValidationError } from "#shared";
import { getGenerationDbClient } from "./generationClient.js";

const STRICT_ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|\+00:00)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeCursorTimestamp(raw) {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (STRICT_ISO_UTC_RE.test(trimmed)) {
      return trimmed;
    }
    const pgUtcNormalized = trimmed.replace(" ", "T").replace(/\+00$/, "+00:00");
    if (STRICT_ISO_UTC_RE.test(pgUtcNormalized)) {
      return pgUtcNormalized;
    }
  }
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return String(raw || "");
}

function createInvalidCursorError() {
  const err = new ValidationError("invalid_cursor", "Invalid pagination cursor.", {
    statusCode: 400,
    context: { param: "cursor" },
  });
  err.param = "cursor";
  return err;
}

function assertValidTimestampCursor(decodedCursor) {
  if (!decodedCursor) return;
  const safeT = typeof decodedCursor.t === "string" ? decodedCursor.t.trim() : "";
  const safeId = typeof decodedCursor.id === "string" ? decodedCursor.id.trim() : "";
  if (
    typeof decodedCursor !== "object" ||
    Array.isArray(decodedCursor) ||
    !STRICT_ISO_UTC_RE.test(safeT) ||
    Number.isNaN(Date.parse(safeT)) ||
    !UUID_RE.test(safeId)
  ) {
    throw createInvalidCursorError();
  }
}

function extractConstraintName(error) {
  if (typeof error?.constraint === "string" && error.constraint.trim()) {
    return error.constraint.trim();
  }
  const combined = `${error?.message || ""} ${error?.details || ""}`;
  const match = combined.match(/unique constraint\s+"([^"]+)"/i);
  if (match?.[1]) {
    return match[1];
  }
  if (/idx_generations_user_idem/i.test(combined) || /idempotency_key/i.test(combined)) {
    return "idx_generations_user_idem";
  }
  if (/billing_reference_id/i.test(combined)) {
    return "generations_billing_reference_id_key";
  }
  return null;
}

function normalizeGenerationRow(row) {
  if (!row || typeof row !== "object") return row;
  return {
    ...row,
    media_ids: Array.isArray(row.media_ids) ? row.media_ids : [],
    input: row.input && typeof row.input === "object" && !Array.isArray(row.input) ? row.input : {},
    metadata: row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata : {},
    credits_held: Number(row.credits_held ?? 0),
    credits_charged: Number(row.credits_charged ?? 0),
    webhook_events: Array.isArray(row.webhook_events)
      ? row.webhook_events
      : ["generation.completed", "generation.failed"],
  };
}

export class GenerationRepository {
  constructor(client = null) {
    this.dbClient = client && typeof client.from === "function" ? client : null;
    this.tableName = "generations";
  }

  client() {
    return this.dbClient || getGenerationDbClient();
  }

  /**
   * Inserts a new `public.generations` row.
   * Preserves Postgres `23505` unique violation `code` and `constraint` cleanly
   * so callers can handle idempotency replays deterministically.
   *
   * @param {Object} row
   * @returns {Promise<Object>}
   */
  async create(row) {
    const payload = { ...row };
    const { data, error } = await this.client()
      .from(this.tableName)
      .insert(payload)
      .select()
      .single();

    if (error) {
      if (String(error.code) === "23505") {
        const constraint = extractConstraintName(error);
        const dupErr = new Error(error.message || "Duplicate generation record");
        dupErr.code = "23505";
        dupErr.constraint = constraint;
        dupErr.details = error.details || null;
        dupErr.cause = error;
        throw dupErr;
      }
      throw error;
    }

    return normalizeGenerationRow(data);
  }

  /**
   * Finds a generation row by primary key ID.
   *
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  async findById(id) {
    if (!id) return null;
    const { data, error } = await this.client()
      .from(this.tableName)
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (error) throw error;
    return normalizeGenerationRow(data) || null;
  }

  /**
   * Finds a generation row by ID scoped strictly to `userId`.
   *
   * @param {string} id
   * @param {string} userId
   * @returns {Promise<Object|null>}
   */
  async findOwnedById(id, userId) {
    if (!id || !userId) return null;
    const { data, error } = await this.client()
      .from(this.tableName)
      .select("*")
      .eq("id", id)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) throw error;
    if (!data || data.user_id !== userId) {
      return null;
    }
    return normalizeGenerationRow(data);
  }

  /**
   * Looks up an existing generation by `(user_id, idempotency_key)` for DB-level
   * idempotency defense-in-depth.
   *
   * @param {string} userId
   * @param {string} idempotencyKey
   * @returns {Promise<Object|null>}
   */
  async findByIdempotencyKey(userId, idempotencyKey) {
    if (!userId || !idempotencyKey) return null;
    const { data, error } = await this.client()
      .from(this.tableName)
      .select("*")
      .eq("user_id", userId)
      .eq("idempotency_key", idempotencyKey)
      .maybeSingle();

    if (error) throw error;
    if (!data || data.user_id !== userId) {
      return null;
    }
    return normalizeGenerationRow(data);
  }

  /**
   * Keyset-paginated list of generations owned by `userId`.
   * Ordered strictly `created_at DESC, id DESC LIMIT (limit + 1)`.
   *
   * @param {Object} [params]
   * @param {string} params.userId
   * @param {string|null} [params.projectId=null]
   * @param {string|null} [params.assetId=null]
   * @param {string|null} [params.status=null]
   * @param {string|null} [params.modality=null]
   * @param {string|null} [params.model=null]
   * @param {number} [params.limit=20]
   * @param {{ v: 1, t: string, id: string }|null} [params.decodedCursor=null]
   * @returns {Promise<{ items: Object[], hasMore: boolean, nextCursor: string|null }>}
   */
  async listPaginated({
    userId,
    projectId = null,
    assetId = null,
    status = null,
    modality = null,
    model = null,
    limit = 20,
    decodedCursor = null,
  } = {}) {
    if (!userId) {
      return { items: [], hasMore: false, nextCursor: null };
    }

    const safeLimit = Number.isInteger(Number(limit))
      ? Math.max(1, Math.min(100, Number(limit)))
      : 20;

    let query = this.client()
      .from(this.tableName)
      .select("*")
      .eq("user_id", userId);

    if (projectId) {
      query = query.eq("project_id", projectId);
    }
    if (assetId) {
      query = query.eq("asset_id", assetId);
    }
    if (status) {
      query = query.eq("status", status);
    }
    if (modality) {
      query = query.eq("modality", modality);
    }
    if (model) {
      query = query.eq("model", model);
    }
    if (decodedCursor !== null && decodedCursor !== undefined) {
      assertValidTimestampCursor(decodedCursor);
      const safeT = decodedCursor.t.trim();
      const safeId = decodedCursor.id.trim();
      query = query.or(`created_at.lt.${safeT},and(created_at.eq.${safeT},id.lt.${safeId})`);
    }

    query = query
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(safeLimit + 1);

    const { data, error } = await query;
    if (error) throw error;

    const rows = (data || []).map(normalizeGenerationRow);
    const hasMore = rows.length > safeLimit;
    const items = hasMore ? rows.slice(0, safeLimit) : rows;
    const lastItem = hasMore && items.length > 0 ? items[items.length - 1] : null;
    const nextCursor =
      lastItem && lastItem.created_at && lastItem.id
        ? encodeCursor({
            v: 1,
            t: normalizeCursorTimestamp(lastItem.created_at),
            id: lastItem.id,
          })
        : null;

    return { items, hasMore, nextCursor };
  }

  /**
   * Transitions a queued generation into `processing` and stamps `started_at`.
   * Conditional on `status = 'queued'` so a canceled or already-completed generation
   * is never resurrected.
   *
   * @param {string} id
   * @param {{ startedAt?: string }} [options]
   * @returns {Promise<Object|null>}
   */
  async markProcessing(id, { startedAt = new Date().toISOString() } = {}) {
    if (!id) return null;
    const { data, error } = await this.client()
      .from(this.tableName)
      .update({
        status: "processing",
        started_at: startedAt,
      })
      .eq("id", id)
      .eq("status", "queued")
      .select()
      .maybeSingle();

    if (error) throw error;
    return normalizeGenerationRow(data) || null;
  }

  /**
   * Marks an active generation (`queued` or `processing`) as `succeeded`.
   *
   * @param {string} id
   * @param {{ creditsCharged?: number, completedAt?: string }} [options]
   * @returns {Promise<Object|null>}
   */
  async markSucceeded(id, { creditsCharged = 0, completedAt = new Date().toISOString() } = {}) {
    if (!id) return null;
    const { data, error } = await this.client()
      .from(this.tableName)
      .update({
        status: "succeeded",
        credits_charged: Number(creditsCharged ?? 0),
        error_code: null,
        error_message: null,
        completed_at: completedAt,
      })
      .eq("id", id)
      .in("status", ["queued", "processing"])
      .select()
      .maybeSingle();

    if (error) throw error;
    return normalizeGenerationRow(data) || null;
  }

  /**
   * Marks an active generation (`queued` or `processing`) as `failed` with zero credits charged.
   *
   * @param {string} id
   * @param {{ errorCode?: string, errorMessage?: string, completedAt?: string }} [options]
   * @returns {Promise<Object|null>}
   */
  async markFailed(
    id,
    {
      errorCode = "generation_failed",
      errorMessage = "Generation failed.",
      completedAt = new Date().toISOString(),
    } = {}
  ) {
    if (!id) return null;
    const { data, error } = await this.client()
      .from(this.tableName)
      .update({
        status: "failed",
        error_code: errorCode || "generation_failed",
        error_message: errorMessage || "Generation failed.",
        credits_charged: 0,
        completed_at: completedAt,
      })
      .eq("id", id)
      .in("status", ["queued", "processing"])
      .select()
      .maybeSingle();

    if (error) throw error;
    return normalizeGenerationRow(data) || null;
  }

  /**
   * Atomically transitions a `queued` generation to `canceled` (`WHERE id = $1 AND status = 'queued'`).
   * Returns the updated row or `null` if the worker already picked it up or it is no longer queued.
   *
   * @param {string} id
   * @param {{ completedAt?: string }} [options]
   * @returns {Promise<Object|null>}
   */
  async markCanceled(id, { completedAt = new Date().toISOString() } = {}) {
    if (!id) return null;
    const { data, error } = await this.client()
      .from(this.tableName)
      .update({
        status: "canceled",
        credits_charged: 0,
        completed_at: completedAt,
      })
      .eq("id", id)
      .eq("status", "queued")
      .select()
      .maybeSingle();

    if (error) throw error;
    return normalizeGenerationRow(data) || null;
  }
}

export default GenerationRepository;
