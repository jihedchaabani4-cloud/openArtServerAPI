/**
 * @owns System 3: Billing & Wallet
 *
 * WalletService
 * ─────────────────────────────────────────────────────────────────────────────
 * Canonical service for user credit balance, two-phase holds (reserve / settle / release),
 * settlements, refunds, and cursor-paginated transaction queries.
 */
import { createLogger, LogEvents, envConfig, parsePaginationParams } from "#shared";
import {
  WalletError,
  BillingConfigurationError,
  BillingNotFoundError,
  BillingValidationError,
} from "../errors.js";
import { createDefaultBillingRepositories } from "../db/billingRepositoryFactory.js";

const walletLogger = createLogger("wallet");
const billingLogger = createLogger("billing");

const VALID_V1_TX_TYPES = new Set(["debit", "credit"]);
const VALID_V1_TX_STATUSES = new Set(["pending", "completed", "failed"]);

/**
 * Maps a raw `public.transactions` row into the canonical /v1 Transaction DTO (100% snake_case).
 */
export function toTransactionV1Dto(row) {
  if (!row || typeof row !== "object") return null;
  return {
    id: row.id,
    type: typeof row.type === "string" ? row.type.toLowerCase() : null,
    status: typeof row.status === "string" ? row.status.toLowerCase() : null,
    amount: Number(row.amount ?? 0),
    reference_id: row.reference_id ?? null,
    metadata:
      row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
        ? row.metadata
        : {},
    expires_at: row.expires_at ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

/**
 * Maps a raw Lemon Squeezy CREDIT `public.transactions` row into the canonical /v1 Purchase DTO.
 */
export function toPurchaseV1Dto(row) {
  if (!row || typeof row !== "object") return null;
  const meta =
    row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? row.metadata
      : {};
  const rawOrderId = meta.order_id ?? meta.orderId ?? null;
  const rawPackageId = meta.package_id ?? meta.packageId ?? null;
  return {
    id: row.id,
    credits: Number(row.amount ?? 0),
    order_id: rawOrderId !== null && rawOrderId !== undefined ? String(rawOrderId) : null,
    package_id: rawPackageId !== null && rawPackageId !== undefined ? String(rawPackageId) : null,
    status: typeof row.status === "string" ? row.status.toLowerCase() : null,
    created_at: row.created_at ?? null,
  };
}

export { WalletError, BillingConfigurationError };

export class WalletService {
  HOLD_TTL_SECONDS = 10 * 60; // 10 minutes TTL
  METADATA_MAX_BYTES = 4096;

  constructor(supabaseUrlOrDeps, supabaseServiceKey = null, { usageEventRepo = null, walletRepo = null, txRepo = null, defaultInitialBalance = null } = {}) {
    this._supabase = null;
    if (typeof supabaseUrlOrDeps === "object" && supabaseUrlOrDeps !== null) {
      const deps = supabaseUrlOrDeps;
      this.walletRepo = deps.walletRepo || null;
      this.txRepo = deps.txRepo || deps.transactionRepo || null;
      this.usageEventRepo = deps.usageEventRepo || usageEventRepo || null;
      this.defaultInitialBalance = deps.defaultInitialBalance !== undefined
        ? deps.defaultInitialBalance
        : envConfig.initialWalletBalance;
      this.supabase = deps.supabase || null;
    } else if (typeof supabaseUrlOrDeps === "string") {
      const repos = createDefaultBillingRepositories({ walletRepo, txRepo, usageEventRepo });
      this.walletRepo = repos?.walletRepo || null;
      this.txRepo = repos?.txRepo || null;
      this.usageEventRepo = usageEventRepo || null;
      this.defaultInitialBalance = defaultInitialBalance !== undefined
        ? defaultInitialBalance
        : envConfig.initialWalletBalance;
      this.supabase = repos?.walletRepo?.supabase || null;
    } else {
      this.walletRepo = null;
      this.txRepo = null;
      this.usageEventRepo = null;
      this.defaultInitialBalance = 0;
      this.supabase = null;
    }
  }

  get supabase() {
    return this._supabase;
  }

  set supabase(client) {
    this._supabase = client;
    if (this.walletRepo) this.walletRepo.supabase = client;
    if (this.txRepo) this.txRepo.supabase = client;
  }

  // ─────────────────────────────────────────────
  // WALLET MANAGEMENT
  // ─────────────────────────────────────────────

  async createWallet(userId, initialBalance = this.defaultInitialBalance) {
    if (!this.walletRepo) throw new WalletError("WalletRepository is not configured", "DB_ERROR");
    return this.walletRepo.createOrEnsureWallet(userId, initialBalance);
  }

  async ensureWallet(userId, initialBalance = this.defaultInitialBalance) {
    return this.createWallet(userId, initialBalance);
  }

  // ─────────────────────────────────────────────
  // BILLING RESERVATION API (Unified Entry Point)
  // ─────────────────────────────────────────────

  /**
   * Unified reservation entry point.
   *
   * amount = 0 → NO_CHARGE: records audit event in usage_events,
   *              zero financial movement, no row in transactions.
   * amount > 0 → CHARGEABLE: two-phase commit via hold_credits RPC.
   *
   * @param {{ userId: string, amount: number, referenceId: string, metadata?: object }} params
   * @returns {Promise<Object>}
   */
  async reserve({ userId, amount, referenceId, metadata = {} }) {
    if (typeof amount !== "number" || Number.isNaN(amount) || !Number.isFinite(amount) || amount < 0) {
      const err = new Error(`Invalid billing amount: ${amount}. Amount must be a finite, non-negative number.`);
      err.code = "PRICING_CONFIG_ERROR";
      err.category = "SERVER_FAULT";
      err.statusCode = 500;
      throw err;
    }

    if (amount === 0) {
      if (this.usageEventRepo) {
        await this.usageEventRepo
          .recordActive({ referenceId, userId, metadata })
          .catch((err) => walletLogger.warn({ event: "billing.usage_event.failed", err }, `usage_events recordActive failed (non-fatal): ${err.message}`));
      }
      billingLogger.info({ event: LogEvents.BILLING_COST_CALCULATED, referenceId, amount: 0 }, "Free tier reservation (NO_CHARGE)");
      return {
        kind: "NO_CHARGE",
        status: "ACTIVE",
        referenceId,
        amount: 0,
      };
    }

    // Paid usage path — single-hop atomic financial hold (with 2-hop fallback for mocked/pre-migration repos)
    const { tx, walletId } = await this._holdForUser({ userId, amount, referenceId, metadata });
    walletLogger.info({ event: LogEvents.WALLET_HOLD_CREATED, referenceId, amount: tx.amount ?? amount, userId }, `Placed credit hold of ${tx.amount ?? amount} credits`);
    return {
      kind: "CHARGEABLE",
      status: "HELD",
      referenceId: tx.reference_id || referenceId,
      amount: tx.amount ?? amount,
      walletId: tx.wallet_id || walletId || null,
      transaction: tx,
    };
  }

  /**
   * Settle a reservation after successful execution.
   */
  async settle(reservation, extraMetadata = null) {
    if (!reservation) return null;

    if (reservation.kind === "NO_CHARGE") {
      if (this.usageEventRepo) {
        await this.usageEventRepo
          .markCompleted(reservation.referenceId)
          .catch((err) => walletLogger.warn({ event: "billing.usage_event.failed", err }, `usage_events markCompleted failed (non-fatal): ${err.message}`));
      }
      return { ...reservation, status: "COMPLETED" };
    }

    // CHARGEABLE — commit the financial hold
    await this.commitHoldIdempotent(reservation.referenceId, extraMetadata);
    walletLogger.info({ event: LogEvents.WALLET_CHARGE_COMPLETED, referenceId: reservation.referenceId }, `Committed credit hold for ${reservation.referenceId}`);
    return { ...reservation, status: "COMMITTED" };
  }

  /**
   * Release / rollback a reservation on failure or cancellation.
   */
  async release(reservation, extraMetadata = null) {
    if (!reservation) return null;

    if (reservation.kind === "NO_CHARGE") {
      if (this.usageEventRepo) {
        await this.usageEventRepo
          .markReleased(reservation.referenceId)
          .catch((err) => walletLogger.warn({ event: "billing.usage_event.failed", err }, `usage_events markReleased failed (non-fatal): ${err.message}`));
      }
      return { ...reservation, status: "RELEASED" };
    }

    // CHARGEABLE — rollback the financial hold
    await this.rollback(reservation.referenceId, extraMetadata);
    walletLogger.info({ event: LogEvents.WALLET_HOLD_RELEASED, referenceId: reservation.referenceId }, `Released credit hold for ${reservation.referenceId}`);
    return { ...reservation, status: "RELEASED" };
  }

  // ─────────────────────────────────────────────
  // HOLD / COMMIT / ROLLBACK
  // ─────────────────────────────────────────────

  _mapHoldRpcError(error, referenceId, rpcName) {
    if (this.isMissingRpcError(error)) {
      return new BillingConfigurationError(`[WalletService] RPC ${rpcName} missing (PGRST202 / schema cache): fail closed`);
    }
    if (error.code === "23505") {
      return new WalletError(
        `Transaction ${referenceId} already exists (duplicate)`,
        "DUPLICATE_TRANSACTION"
      );
    }
    const msg = String(error.message || "");
    if (/insufficient funds/i.test(msg)) {
      const insufficientErr = new WalletError(msg, "INSUFFICIENT_FUNDS");
      const availMatch = msg.match(/have\s+([0-9]+(?:\.[0-9]+)?)/i);
      if (availMatch) insufficientErr.available = Number(availMatch[1]);
      return insufficientErr;
    }
    if (/wallet .*not found|wallet not found/i.test(msg)) {
      return new WalletError(msg, "WALLET_NOT_FOUND");
    }
    return new WalletError(error.message, "DB_ERROR");
  }

  async _holdForUser({ userId, amount, referenceId, metadata }) {
    this.validateMetadata(metadata);

    const expiresAt = new Date(Date.now() + this.HOLD_TTL_SECONDS * 1000).toISOString();

    if (typeof this.txRepo?.holdCreditsForUserRpc === "function") {
      const { tx, error } = await this.txRepo.holdCreditsForUserRpc({
        userId,
        amount,
        referenceId,
        metadata,
        expiresAt,
      });

      if (!error && tx) {
        return { tx, walletId: tx.wallet_id || null };
      }

      if (error && !this.isMissingRpcError(error)) {
        throw this._mapHoldRpcError(error, referenceId, "hold_credits_for_user");
      }

      if (error && this.isMissingRpcError(error)) {
        walletLogger.warn(
          { rpc: "hold_credits_for_user" },
          "RPC hold_credits_for_user not found in schema cache, falling back to 2-hop hold_credits"
        );
      }
    }

    const wallet = await this.getWalletOrThrow(userId);
    const tx = await this._holdForWallet({ wallet, userId, amount, referenceId, metadata });
    return { tx, walletId: tx?.wallet_id || wallet.id };
  }

  async _holdForWallet({ wallet, amount, referenceId, metadata }) {
    this.validateMetadata(metadata);

    if (wallet.balance < amount) {
      throw new WalletError(
        `Insufficient funds: need ${amount}, have ${wallet.balance}`,
        "INSUFFICIENT_FUNDS"
      );
    }

    const expiresAt = new Date(Date.now() + this.HOLD_TTL_SECONDS * 1000).toISOString();

    const { tx, error } = await this.txRepo.holdCreditsRpc({
      walletId: wallet.id,
      amount,
      referenceId,
      metadata,
      expiresAt,
    });

    if (error) {
      throw this._mapHoldRpcError(error, referenceId, "hold_credits");
    }

    return tx;
  }

  async hold({ userId, amount, referenceId, metadata = {} }) {
    if (typeof amount !== "number" || Number.isNaN(amount) || !Number.isFinite(amount) || amount <= 0) {
      const err = new Error(`Invalid hold amount: ${amount}. Hold amount must be a positive finite number.`);
      err.code = "PRICING_CONFIG_ERROR";
      err.category = "SERVER_FAULT";
      err.statusCode = 500;
      throw err;
    }

    const { tx } = await this._holdForUser({ userId, amount, referenceId, metadata });
    return tx;
  }

  async commit(referenceId, extraMetadata = null) {
    return this.resolveTransaction(referenceId, "COMPLETED", extraMetadata);
  }

  /**
   * Safe when BullMQ replays the job: if the hold was already committed, this is a no-op.
   */
  async commitHoldIdempotent(referenceId, extraMetadata = null) {
    if (!referenceId) return;
    try {
      return await this.commit(referenceId, extraMetadata);
    } catch (err) {
      let tx = null;
      try {
        if (this.txRepo) {
          tx = await this.txRepo.findByReference(referenceId);
        } else if (this.supabase) {
          const res = await this.supabase
            .from("transactions")
            .select("status")
            .eq("reference_id", referenceId)
            .maybeSingle();
          tx = res?.data;
        }
      } catch (findErr) {
        walletLogger.warn(
          { event: "wallet.idempotent_lookup_failed", referenceId, err: findErr?.message },
          `Failed to lookup transaction status during commit recovery for reference ${referenceId}: ${findErr?.message}`
        );
      }

      if (tx?.status === "COMPLETED") {
        if (extraMetadata && typeof extraMetadata === "object") {
          await this._mergeTransactionMetadata(referenceId, extraMetadata).catch(() => {});
        }
        return { status: "COMPLETED", reference_id: referenceId };
      }
      throw err;
    }
  }

  async rollback(referenceId, extraMetadata = null) {
    return this.resolveTransaction(referenceId, "FAILED", extraMetadata);
  }

  /**
   * Safe when BullMQ retries, crashes, or times out: if the hold was already rolled back, this is a no-op.
   */
  async rollbackHoldIdempotent(referenceId, extraMetadata = null) {
    if (!referenceId) return;
    try {
      return await this.rollback(referenceId, extraMetadata);
    } catch (err) {
      let tx = null;
      try {
        if (this.txRepo) {
          tx = await this.txRepo.findByReference(referenceId);
        } else if (this.supabase) {
          const res = await this.supabase
            .from("transactions")
            .select("status")
            .eq("reference_id", referenceId)
            .maybeSingle();
          tx = res?.data;
        }
      } catch (findErr) {
        walletLogger.warn(
          { event: "wallet.idempotent_lookup_failed", referenceId, err: findErr?.message },
          `Failed to lookup transaction status during rollback recovery for reference ${referenceId}: ${findErr?.message}`
        );
      }

      if (tx?.status === "FAILED") {
        if (extraMetadata && typeof extraMetadata === "object") {
          await this._mergeTransactionMetadata(referenceId, extraMetadata).catch(() => {});
        }
        return { status: "FAILED", reference_id: referenceId };
      }
      throw err;
    }
  }

  /**
   * Extends the TTL of an active PENDING reservation (heartbeat).
   */
  async extendHold(referenceId, additionalSeconds = 300) {
    if (!referenceId || typeof referenceId !== "string" || !referenceId.trim()) return null;
    const seconds = Number(additionalSeconds) || 300;

    const { tx, error } = await this.txRepo.extendHoldRpc({
      referenceId,
      additionalSeconds: seconds,
    });

    if (error) {
      if (this.isMissingRpcError(error)) {
        walletLogger.warn({ rpc: "extend_hold" }, "RPC extend_hold not found, using table fallback");
        return this.extendHoldFallback(referenceId, seconds);
      }
      throw new WalletError(error.message, "DB_ERROR");
    }

    return tx;
  }

  async extendHoldFallback(referenceId, additionalSeconds = 300) {
    if (!this.txRepo?.extendHoldDirect) {
      throw new WalletError("TransactionRepository is not configured", "DB_ERROR");
    }
    return this.txRepo.extendHoldDirect(referenceId, additionalSeconds);
  }

  // ─────────────────────────────────────────────
  // CREDIT
  // ─────────────────────────────────────────────

  async credit({ userId, amount, referenceId, metadata = {} }) {
    this.validateMetadata(metadata);

    const wallet = await this.getWalletOrThrow(userId);

    const { tx, error } = await this.walletRepo.creditWalletRpc({
      walletId: wallet.id,
      amount,
      referenceId,
      metadata,
    });

    if (error) {
      if (this.isMissingRpcError(error)) {
        throw new BillingConfigurationError("[WalletService] RPC credit_wallet missing (PGRST202 / schema cache): fail closed");
      }

      if (error.code === "23505") {
        throw new WalletError(
          `Transaction ${referenceId} already exists (duplicate)`,
          "DUPLICATE_TRANSACTION"
        );
      }

      throw new WalletError(error.message, "DB_ERROR");
    }

    return tx;
  }

  // ─────────────────────────────────────────────
  // QUERIES
  // ─────────────────────────────────────────────

  async getBalance(userId) {
    const wallet = await this.getWalletOrThrow(userId);
    return wallet.balance;
  }

  async checkSufficientFunds(userId, amount) {
    const wallet = await this.getWalletOrThrow(userId);

    if (wallet.balance < amount) {
      throw new WalletError(
        `Insufficient funds: need ${amount}, have ${wallet.balance}`,
        "INSUFFICIENT_FUNDS"
      );
    }

    return true;
  }

  async getTransactions(userId, limit = 20, before = null, beforeId = null) {
    const wallet = await this.getWalletOrThrow(userId);
    const rows = await this.txRepo.getTransactionsByWalletId(wallet.id, { limit, before, beforeId });
    const hasNextPage = rows.length > limit;
    if (hasNextPage) rows.pop();

    const nextCursor = hasNextPage && rows.length > 0
      ? {
          before: rows[rows.length - 1].created_at,
          beforeId: rows[rows.length - 1].id,
        }
      : null;

    return { transactions: rows, nextCursor };
  }

  // ─────────────────────────────────────────────
  // /v1 HEADLESS API QUERIES
  // ─────────────────────────────────────────────

  /**
   * Resolves/ensures the user's wallet and computes active held_credits
   * (sum of PENDING DEBIT holds).
   *
   * @param {string} userId
   * @returns {Promise<{ wallet_id: string, user_id: string, available_credits: number, held_credits: number, currency: "credits", updated_at: string|null }>}
   */
  async getWalletSummary(userId) {
    if (!userId || typeof userId !== "string") {
      throw new BillingValidationError("user_id is required.", {
        code: "invalid_parameter",
        param: "user_id",
      });
    }
    if (!this.walletRepo) {
      throw new WalletError("WalletRepository is not configured", "DB_ERROR");
    }

    let wallet = await this.walletRepo.findByUserId(userId);
    if (!wallet && typeof this.walletRepo.createOrEnsureWallet === "function") {
      wallet = await this.walletRepo.createOrEnsureWallet(userId, this.defaultInitialBalance);
    }
    if (!wallet) {
      throw new BillingNotFoundError("Wallet not found", {
        code: "wallet_not_found",
        context: { userId },
      });
    }

    const heldCredits =
      this.txRepo && typeof this.txRepo.getHeldCreditsByWalletId === "function"
        ? await this.txRepo.getHeldCreditsByWalletId(wallet.id)
        : 0;

    return {
      wallet_id: wallet.id,
      user_id: wallet.user_id ?? userId,
      available_credits: Number(wallet.balance ?? 0),
      held_credits: Number(heldCredits ?? 0),
      currency: "credits",
      updated_at: wallet.updated_at ?? null,
    };
  }

  /**
   * Keyset-paginated /v1 transaction ledger with optional type & status filters.
   *
   * @param {{ userId: string, type?: string|null, status?: string|null, limit?: number|string, cursor?: string|null }} params
   * @returns {Promise<{ data: object[], meta: { limit: number, has_more: boolean, next_cursor: string|null } }>}
   */
  async listTransactionsV1({ userId, type = null, status = null, limit = 20, cursor = null } = {}) {
    if (!userId || typeof userId !== "string") {
      throw new BillingValidationError("user_id is required.", {
        code: "invalid_parameter",
        param: "user_id",
      });
    }

    const { limit: parsedLimit, decodedCursor } = parsePaginationParams(
      { limit, cursor },
      { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
    );

    let dbType = null;
    if (type !== undefined && type !== null && type !== "") {
      const normalizedType = String(type).trim().toLowerCase();
      if (!VALID_V1_TX_TYPES.has(normalizedType)) {
        throw new BillingValidationError("type must be one of: debit, credit.", {
          code: "invalid_parameter",
          param: "type",
        });
      }
      dbType = normalizedType.toUpperCase();
    }

    let dbStatus = null;
    if (status !== undefined && status !== null && status !== "") {
      const normalizedStatus = String(status).trim().toLowerCase();
      if (!VALID_V1_TX_STATUSES.has(normalizedStatus)) {
        throw new BillingValidationError("status must be one of: pending, completed, failed.", {
          code: "invalid_parameter",
          param: "status",
        });
      }
      dbStatus = normalizedStatus.toUpperCase();
    }

    if (!this.walletRepo) {
      throw new WalletError("WalletRepository is not configured", "DB_ERROR");
    }
    if (!this.txRepo) {
      throw new WalletError("TransactionRepository is not configured", "DB_ERROR");
    }

    const wallet = await this.walletRepo.findByUserId(userId);
    if (!wallet) {
      return {
        data: [],
        meta: {
          limit: parsedLimit,
          has_more: false,
          next_cursor: null,
        },
      };
    }

    const { items, hasMore, nextCursor } = await this.txRepo.listPaginated(wallet.id, {
      type: dbType,
      status: dbStatus,
      limit: parsedLimit,
      decodedCursor,
    });

    return {
      data: (items || []).map(toTransactionV1Dto),
      meta: {
        limit: parsedLimit,
        has_more: Boolean(hasMore),
        next_cursor: hasMore ? (nextCursor ?? null) : null,
      },
    };
  }

  /**
   * Fetches a single owned transaction by UUID or reference_id.
   * Throws BillingNotFoundError (404, code: "transaction_not_found") if missing or foreign.
   *
   * @param {{ userId: string, idOrReference: string }} params
   * @returns {Promise<object>}
   */
  async getTransactionV1({ userId, idOrReference } = {}) {
    if (!userId || typeof userId !== "string") {
      throw new BillingValidationError("user_id is required.", {
        code: "invalid_parameter",
        param: "user_id",
      });
    }
    if (!idOrReference || typeof idOrReference !== "string" || !idOrReference.trim()) {
      throw new BillingValidationError("Transaction id is required.", {
        code: "invalid_parameter",
        param: "id",
      });
    }
    if (!this.walletRepo) {
      throw new WalletError("WalletRepository is not configured", "DB_ERROR");
    }
    if (!this.txRepo) {
      throw new WalletError("TransactionRepository is not configured", "DB_ERROR");
    }

    const wallet = await this.walletRepo.findByUserId(userId);
    if (!wallet) {
      throw new BillingNotFoundError("Transaction not found", {
        code: "transaction_not_found",
        context: { idOrReference },
      });
    }

    const tx = await this.txRepo.findOwnedByIdOrReference(wallet.id, idOrReference.trim());
    if (!tx) {
      throw new BillingNotFoundError("Transaction not found", {
        code: "transaction_not_found",
        context: { idOrReference },
      });
    }

    return toTransactionV1Dto(tx);
  }

  /**
   * Keyset-paginated /v1 Lemon Squeezy credit purchases (SQL-filtered CREDIT + source=lemon_squeezy).
   *
   * @param {{ userId: string, limit?: number|string, cursor?: string|null }} params
   * @returns {Promise<{ data: object[], meta: { limit: number, has_more: boolean, next_cursor: string|null } }>}
   */
  async listPurchasesV1({ userId, limit = 20, cursor = null } = {}) {
    if (!userId || typeof userId !== "string") {
      throw new BillingValidationError("user_id is required.", {
        code: "invalid_parameter",
        param: "user_id",
      });
    }

    const { limit: parsedLimit, decodedCursor } = parsePaginationParams(
      { limit, cursor },
      { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
    );

    if (!this.walletRepo) {
      throw new WalletError("WalletRepository is not configured", "DB_ERROR");
    }
    if (!this.txRepo) {
      throw new WalletError("TransactionRepository is not configured", "DB_ERROR");
    }

    const wallet = await this.walletRepo.findByUserId(userId);
    if (!wallet) {
      return {
        data: [],
        meta: {
          limit: parsedLimit,
          has_more: false,
          next_cursor: null,
        },
      };
    }

    const { items, hasMore, nextCursor } = await this.txRepo.listPaginated(wallet.id, {
      type: "CREDIT",
      source: "lemon_squeezy",
      limit: parsedLimit,
      decodedCursor,
    });

    return {
      data: (items || []).map(toPurchaseV1Dto),
      meta: {
        limit: parsedLimit,
        has_more: Boolean(hasMore),
        next_cursor: hasMore ? (nextCursor ?? null) : null,
      },
    };
  }

  // ─────────────────────────────────────────────
  // EXPIRE STALE HOLDS
  // ─────────────────────────────────────────────

  async expireStaleHolds() {
    const { data, error } = await this.txRepo.expireStaleHoldsRpc();

    if (error) {
      if (this.isMissingRpcError(error)) {
        walletLogger.warn({ rpc: "expire_stale_holds" }, "RPC expire_stale_holds not found, using table fallback");
        return this.expireStaleHoldsFallback();
      }
      throw new WalletError(error.message, "DB_ERROR");
    }

    if (Array.isArray(data)) return data.length;
    if (typeof data === "number") return data;
    return typeof data?.count === "number" ? data.count : 0;
  }

  async reapExpiredHolds() {
    const { data, error } = await this.txRepo.expireStaleHoldsRpc();
    let expiredTxs = [];

    if (!error && data) {
      expiredTxs = Array.isArray(data) ? data : (data?.records || []);
    } else if (error) {
      if (this.isMissingRpcError(error)) {
        walletLogger.warn({ rpc: "expire_stale_holds" }, "RPC expire_stale_holds not found, using table fallback");
        expiredTxs = await this.expireStaleHoldsFallback({ returnRows: true });
      } else {
        throw new WalletError(error.message, "DB_ERROR");
      }
    }

    return (expiredTxs || []).map((tx) => {
      const containerId = tx.metadata?.assetId || tx.metadata?.workflowId || null;
      return {
        holdId: tx.reference_id || tx.id,
        referenceId: tx.reference_id,
        assetId: containerId,
        workflowId: containerId,
        mediaId: tx.metadata?.mediaId || null,
        amount: tx.amount,
        walletId: tx.wallet_id,
        transactionId: tx.id,
      };
    });
  }

  // ─────────────────────────────────────────────
  // INTERNAL HELPERS
  // ─────────────────────────────────────────────

  async getWalletOrThrow(userId) {
    if (!this.walletRepo) throw new WalletError("WalletRepository is not configured", "DB_ERROR");
    const data = await this.walletRepo.findByUserId(userId);
    if (!data) throw new WalletError(`Wallet not found for user ${userId}`, "WALLET_NOT_FOUND");
    return data;
  }

  async getWalletByIdOrThrow(walletId) {
    if (!this.walletRepo) throw new WalletError("WalletRepository is not configured", "DB_ERROR");
    const data = await this.walletRepo.findById(walletId);
    if (!data) throw new WalletError(`Wallet not found for id ${walletId}`, "WALLET_NOT_FOUND");
    return data;
  }

  async getTransactionByReferenceOrThrow(referenceId) {
    if (!this.txRepo) throw new WalletError("TransactionRepository is not configured", "DB_ERROR");
    const data = await this.txRepo.findByReference(referenceId);
    if (!data) {
      throw new WalletError(
        `Transaction not found for reference ${referenceId}`,
        "TRANSACTION_NOT_FOUND"
      );
    }
    return data;
  }

  async resolveTransaction(referenceId, newStatus, extraMetadata = null) {
    const fnName =
      newStatus === "COMPLETED" ? "commit_transaction" : "rollback_transaction";

    const hasExtra = Boolean(
      extraMetadata && typeof extraMetadata === "object" && Object.keys(extraMetadata).length > 0
    );

    const { tx, error, metadataAppliedAtomically } = await this.txRepo.resolveTransactionRpc(
      fnName,
      referenceId,
      hasExtra ? extraMetadata : null
    );

    if (error) {
      if (this.isMissingRpcError(error)) {
        throw new BillingConfigurationError(`[WalletService] RPC ${fnName} missing (PGRST202 / schema cache): fail closed`);
      }

      throw new WalletError(error.message, "TRANSACTION_NOT_FOUND");
    }

    // Only issue legacy 2-hop mergeMetadata when the repository explicitly fell back to a 1-arg RPC.
    if (hasExtra && metadataAppliedAtomically === false && typeof this.txRepo?.mergeMetadata === "function") {
      await this._mergeTransactionMetadata(referenceId, extraMetadata).catch(() => {});
    }

    return tx;
  }

  async _mergeTransactionMetadata(referenceId, extraMetadata) {
    await this.txRepo.mergeMetadata(referenceId, extraMetadata);
  }

  isMissingRpcError(error) {
    const message = String(error?.message || "").toLowerCase();
    return error?.code === "PGRST202" || message.includes("schema cache");
  }

  validateMetadata(metadata) {
    if (typeof metadata !== "object" || Array.isArray(metadata) || metadata === null) {
      throw new WalletError("Metadata must be a plain object", "INVALID_METADATA");
    }
    const json = JSON.stringify(metadata);
    const bytes = Buffer.byteLength(json, "utf8");
    if (bytes > this.METADATA_MAX_BYTES) {
      throw new WalletError(
        `Metadata too large (max ${this.METADATA_MAX_BYTES} bytes)`,
        "INVALID_METADATA"
      );
    }
  }

  async expireStaleHoldsFallback(options = {}) {
    const returnRows = options?.returnRows === true;
    const now = new Date().toISOString();

    const { expired, error } = await this.txRepo.expireStaleHoldsDirect(now);
    if (error) throw new WalletError(error.message, "DB_ERROR");

    for (const tx of expired || []) {
      const wallet = await this.getWalletByIdOrThrow(tx.wallet_id);
      await this.walletRepo.restoreBalance(wallet.id, tx.amount, wallet.balance);
    }

    return returnRows ? (expired || []) : (expired?.length ?? 0);
  }
}

export default WalletService;
