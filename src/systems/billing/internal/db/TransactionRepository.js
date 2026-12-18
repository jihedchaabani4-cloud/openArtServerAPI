/**
 * @owns Persistence and atomic RPC operations for public.transactions table.
 *
 * TransactionRepository (System 3: Billing & Wallet)
 */
import { encodeCursor, ValidationError } from "#shared";
import { WalletError, BillingConfigurationError } from "../errors.js";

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

export class TransactionRepository {
    /**
     * @param {import('@supabase/supabase-js').SupabaseClient} supabaseClient
     */
    constructor(supabaseClient) {
        if (!supabaseClient) {
            throw new BillingConfigurationError("[TransactionRepository] supabaseClient is required");
        }
        this.supabase = supabaseClient;
    }

    /**
     * Executes the atomic hold_credits RPC.
     */
    async holdCreditsRpc({ walletId, amount, referenceId, metadata = {}, expiresAt }) {
        const { data: tx, error } = await this.supabase.rpc("hold_credits", {
            p_wallet_id: walletId,
            p_amount: amount,
            p_reference_id: referenceId,
            p_metadata: metadata,
            p_expires_at: expiresAt,
        });
        return { tx, error };
    }

    /**
     * Executes the single-hop atomic hold_credits_for_user RPC (resolves wallet by user_id in DB).
     */
    async holdCreditsForUserRpc({ userId, amount, referenceId, metadata = {}, expiresAt }) {
        const { data: tx, error } = await this.supabase.rpc("hold_credits_for_user", {
            p_user_id: userId,
            p_amount: amount,
            p_reference_id: referenceId,
            p_metadata: metadata,
            p_expires_at: expiresAt,
        });
        return { tx, error };
    }

    /**
     * Executes the atomic extend_hold RPC.
     */
    async extendHoldRpc({ referenceId, additionalSeconds = 300 }) {
        const { data: tx, error } = await this.supabase.rpc("extend_hold", {
            p_reference_id: referenceId,
            p_additional_seconds: additionalSeconds,
        });
        return { tx, error };
    }

    /**
     * Executes the atomic expire_stale_holds RPC.
     */
    async expireStaleHoldsRpc() {
        const { data, error } = await this.supabase.rpc("expire_stale_holds");
        return { data, error };
    }

    /**
     * Executes either commit_transaction or rollback_transaction RPC.
     * Passes p_extra_metadata atomically when provided, falling back to the 1-arg RPC
     * if a pre-migration PostgREST schema cache returns PGRST202.
     */
    async resolveTransactionRpc(fnName, referenceId, extraMetadata = null) {
        const hasExtra = Boolean(
            extraMetadata && typeof extraMetadata === "object" && Object.keys(extraMetadata).length > 0
        );
        const params = hasExtra
            ? { p_reference_id: referenceId, p_extra_metadata: extraMetadata }
            : { p_reference_id: referenceId };

        const { data: tx, error } = await this.supabase.rpc(fnName, params);

        if (
            error &&
            hasExtra &&
            (error.code === "PGRST202" || String(error.message || "").toLowerCase().includes("schema cache"))
        ) {
            const fallback = await this.supabase.rpc(fnName, { p_reference_id: referenceId });
            return { tx: fallback.data, error: fallback.error, metadataAppliedAtomically: false };
        }

        return { tx, error, metadataAppliedAtomically: hasExtra && !error };
    }

    /**
     * Finds a single transaction by reference_id or returns null.
     */
    async findByReference(referenceId) {
        const { data, error } = await this.supabase
            .from("transactions")
            .select("*")
            .eq("reference_id", referenceId)
            .maybeSingle();

        if (error) throw new WalletError(error.message, "DB_ERROR");
        return data;
    }

    /**
     * Queries paginated transactions for a given walletId with cursor support.
     */
    async getTransactionsByWalletId(walletId, { limit = 20, before = null, beforeId = null } = {}) {
        let query = this.supabase
            .from("transactions")
            .select("*")
            .eq("wallet_id", walletId)
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .limit(limit + 1);

        if (before && beforeId) {
            const safeBefore = String(before);
            const safeBeforeId = String(beforeId);
            if (/^\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?$/i.test(safeBefore) && /^[A-Za-z0-9_-]{1,128}$/.test(safeBeforeId)) {
                query = query.or(
                    `created_at.lt.${safeBefore},and(created_at.eq.${safeBefore},id.lt.${safeBeforeId})`
                );
            }
        }

        const { data, error } = await query;
        if (error) throw new WalletError(error.message, "DB_ERROR");
        return data ?? [];
    }

    /**
     * Sums active PENDING DEBIT hold amounts for a wallet.
     * Uses idx_transactions_wallet_pending_debits partial index.
     *
     * @param {string} walletId
     * @returns {Promise<number>}
     */
    async getHeldCreditsByWalletId(walletId) {
        if (!walletId) return 0;

        const { data, error } = await this.supabase
            .from("transactions")
            .select("amount")
            .eq("wallet_id", walletId)
            .eq("type", "DEBIT")
            .eq("status", "PENDING");

        if (error) throw new WalletError(error.message, "DB_ERROR");

        const total = (data || []).reduce((sum, row) => {
            const amount = Number(row?.amount);
            return sum + (Number.isFinite(amount) ? amount : 0);
        }, 0);

        return Math.round(total * 100) / 100;
    }

    /**
     * Finds a single transaction scoped to `wallet_id = walletId` matching
     * `id = idOrRef` (when UUID) or `reference_id = idOrRef`.
     * Returns null when missing or owned by another wallet.
     *
     * @param {string} walletId
     * @param {string} idOrRef
     * @returns {Promise<object|null>}
     */
    async findOwnedByIdOrReference(walletId, idOrRef) {
        if (!walletId || typeof idOrRef !== "string") return null;
        const clean = idOrRef.trim();
        if (!clean) return null;

        if (UUID_RE.test(clean)) {
            const { data, error } = await this.supabase
                .from("transactions")
                .select("*")
                .eq("wallet_id", walletId)
                .eq("id", clean)
                .maybeSingle();

            if (error) throw new WalletError(error.message, "DB_ERROR");
            if (data && data.wallet_id === walletId) {
                return data;
            }

            // Fallback in case a transaction's reference_id itself is a bare UUID
            const { data: refData, error: refError } = await this.supabase
                .from("transactions")
                .select("*")
                .eq("wallet_id", walletId)
                .eq("reference_id", clean)
                .maybeSingle();

            if (refError) throw new WalletError(refError.message, "DB_ERROR");
            return refData && refData.wallet_id === walletId ? refData : null;
        }

        const { data, error } = await this.supabase
            .from("transactions")
            .select("*")
            .eq("wallet_id", walletId)
            .eq("reference_id", clean)
            .maybeSingle();

        if (error) throw new WalletError(error.message, "DB_ERROR");
        return data && data.wallet_id === walletId ? data : null;
    }

    /**
     * Keyset-paginated transactions list ordered by `created_at DESC, id DESC`.
     * Supports both `listPaginated(walletId, options)` and `listPaginated({ walletId, ... })`.
     *
     * @param {string|object} walletIdOrParams
     * @param {{ type?: string|null, status?: string|null, source?: string|null, limit?: number, decodedCursor?: { v: 1, t: string, id: string }|null }} [maybeOptions]
     * @returns {Promise<{ items: object[], hasMore: boolean, nextCursor: string|null }>}
     */
    async listPaginated(walletIdOrParams, maybeOptions = {}) {
        const isObjArg = walletIdOrParams && typeof walletIdOrParams === "object";
        const walletId = isObjArg ? walletIdOrParams.walletId : walletIdOrParams;
        const {
            type = null,
            status = null,
            source = null,
            limit = 20,
            decodedCursor = null,
        } = isObjArg ? walletIdOrParams : (maybeOptions || {});

        if (!walletId) {
            return { items: [], hasMore: false, nextCursor: null };
        }

        const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 20;

        let query = this.supabase
            .from("transactions")
            .select("*")
            .eq("wallet_id", walletId);

        if (type) {
            query = query.eq("type", String(type).trim().toUpperCase());
        }
        if (status) {
            query = query.eq("status", String(status).trim().toUpperCase());
        }
        if (source) {
            query = query.eq("metadata->>source", String(source).trim());
        }

        if (decodedCursor !== null && decodedCursor !== undefined) {
            const safeT = typeof decodedCursor.t === "string" ? decodedCursor.t.trim() : "";
            const safeId = typeof decodedCursor.id === "string" ? decodedCursor.id.trim() : "";
            if (!STRICT_ISO_UTC_RE.test(safeT) || !UUID_RE.test(safeId)) {
                throw createInvalidCursorError();
            }
            query = query.or(`created_at.lt.${safeT},and(created_at.eq.${safeT},id.lt.${safeId})`);
        }

        query = query
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .limit(safeLimit + 1);

        const { data, error } = await query;
        if (error) throw new WalletError(error.message, "DB_ERROR");

        const rows = Array.isArray(data) ? data : [];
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
     * Merges extraMetadata into existing transaction metadata.
     */
    async mergeMetadata(referenceId, extraMetadata) {
        const { data: current } = await this.supabase
            .from("transactions")
            .select("metadata")
            .eq("reference_id", referenceId)
            .maybeSingle();

        const merged = { ...(current?.metadata || {}), ...extraMetadata };
        await this.supabase
            .from("transactions")
            .update({ metadata: merged })
            .eq("reference_id", referenceId);
    }

    /**
     * Updates transaction fields by reference_id.
     */
    async updateByReference(referenceId, fields) {
        const { data, error } = await this.supabase
            .from("transactions")
            .update(fields)
            .eq("reference_id", referenceId)
            .select("*")
            .maybeSingle();

        return { data, error };
    }

    /**
     * Updates transaction status with optimistic lock on fromStatus.
     */
    async updateStatusWithOptimisticLock({ id, fromStatus = "PENDING", toStatus }) {
        const { data, error } = await this.supabase
            .from("transactions")
            .update({ status: toStatus })
            .eq("id", id)
            .eq("status", fromStatus)
            .select("*")
            .single();

        return { data, error };
    }

    /**
     * Inserts a transaction record (for optimistic fallback).
     */
    async insertTransaction(txData) {
        const { data: tx, error: txError } = await this.supabase
            .from("transactions")
            .insert(txData)
            .select("*")
            .single();

        return { tx, txError };
    }

    /**
     * Deletes a transaction record by id (for optimistic fallback rollback).
     */
    async deleteById(id) {
        await this.supabase
            .from("transactions")
            .delete()
            .eq("id", id);
    }

    /**
     * Deletes a transaction record by reference_id (for optimistic fallback rollback).
     */
    async deleteByReference(referenceId) {
        await this.supabase
            .from("transactions")
            .delete()
            .eq("reference_id", referenceId);
    }

    /**
     * Finds expired PENDING transactions (for optimistic fallback reaper).
     */
    async findExpiredPending(nowIso) {
        const { data, error } = await this.supabase
            .from("transactions")
            .select("*")
            .eq("status", "PENDING")
            .lt("expires_at", nowIso);

        return { data, error };
    }

    /**
     * Atomic claim: updates status to FAILED where status is PENDING and expires_at < now.
     */
    async expireStaleHoldsDirect(nowIso) {
        const { data: expired, error } = await this.supabase
            .from("transactions")
            .update({ status: "FAILED" })
            .eq("status", "PENDING")
            .lt("expires_at", nowIso)
            .select("*");

        return { expired, error };
    }

    /**
     * Finds completed transactions for a wallet (for reconciliation).
     */
    async findCompletedByWalletId(walletId) {
        const { data, error } = await this.supabase
            .from("transactions")
            .select("type, amount, status")
            .eq("wallet_id", walletId)
            .eq("status", "COMPLETED");

        return { data, error };
    }

    /**
     * Direct table fallback for extendHold when extend_hold RPC is unavailable.
     */
    async extendHoldDirect(referenceId, additionalSeconds = 300) {
        const { data: currentTx, error: fetchErr } = await this.supabase
            .from("transactions")
            .select("*")
            .eq("reference_id", referenceId)
            .maybeSingle();

        if (fetchErr) throw new WalletError(fetchErr.message, "DB_ERROR");
        if (!currentTx) {
            throw new WalletError(`Transaction not found for reference ${referenceId}`, "TRANSACTION_NOT_FOUND");
        }
        if (currentTx.status !== "PENDING") {
            throw new WalletError(`Cannot extend transaction with status ${currentTx.status}`, "INVALID_STATUS");
        }

        const currentExpiresMs = currentTx.expires_at ? new Date(currentTx.expires_at).getTime() : Date.now();
        const newExpiresAt = new Date(Math.max(Date.now(), currentExpiresMs) + additionalSeconds * 1000).toISOString();

        const { data: updatedTx, error: updateErr } = await this.supabase
            .from("transactions")
            .update({ expires_at: newExpiresAt })
            .eq("reference_id", referenceId)
            .eq("status", "PENDING")
            .select()
            .maybeSingle();

        if (updateErr) throw new WalletError(updateErr.message, "DB_ERROR");
        return updatedTx;
    }
}

export default TransactionRepository;
