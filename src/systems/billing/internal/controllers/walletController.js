/**
 * System 3: Billing & Wallet — /v1/wallet Controller (Internal)
 *
 * Pure HTTP adapter: validates inbound params/query with Zod, delegates to WalletService,
 * emits canonical /v1 { data } / { data, meta } envelopes in 100% snake_case, and forwards
 * all errors to Express error middleware via next(err).
 */
import { createLogger, validateSchema, z } from "#shared";
import { getWalletService } from "../services/serviceAccessor.js";

const walletLogger = createLogger("wallet_controller");

const emptyToUndefined = (val) => (val === "" ? undefined : val);

const ListTransactionsQuerySchema = z.object({
    type: z.preprocess(emptyToUndefined, z.enum(["debit", "credit"]).optional()),
    status: z.preprocess(emptyToUndefined, z.enum(["pending", "completed", "failed"]).optional()),
    limit: z.union([z.string(), z.number()]).optional(),
    cursor: z.string().optional(),
});

const TransactionIdParamSchema = z.object({
    id: z.string().trim().min(1, "Transaction id is required.").max(255),
});

/**
 * GET /v1/wallet
 * Returns wallet summary including available_credits and active held_credits.
 */
export async function getWalletSummary(req, res, next) {
    const start = Date.now();
    const userId = req.user?.id;

    try {
        const walletService = req.walletService || getWalletService();
        const data = await walletService.getWalletSummary(userId);

        walletLogger.info(
            {
                operation: "get-wallet",
                status: "success",
                userId,
                durationMs: Date.now() - start,
            },
            "Wallet summary fetched"
        );

        return res.status(200).json({ data });
    } catch (err) {
        walletLogger.error(
            {
                operation: "get-wallet",
                status: "error",
                userId,
                error: err?.message,
                code: err?.code,
                durationMs: Date.now() - start,
            },
            "Failed to fetch wallet summary"
        );
        return next(err);
    }
}

/**
 * GET /v1/wallet/transactions
 * Returns cursor-paginated wallet transactions with optional type & status filters.
 */
export async function listTransactions(req, res, next) {
    const start = Date.now();
    const userId = req.user?.id;

    try {
        const query = validateSchema(ListTransactionsQuerySchema, req.query ?? {}, "query");
        const walletService = req.walletService || getWalletService();
        const result = await walletService.listTransactionsV1({
            userId,
            type: query.type ?? null,
            status: query.status ?? null,
            limit: query.limit,
            cursor: query.cursor ?? null,
        });

        walletLogger.info(
            {
                operation: "list-transactions",
                status: "success",
                userId,
                limit: result.meta.limit,
                count: result.data.length,
                durationMs: Date.now() - start,
            },
            "Transactions fetched"
        );

        return res.status(200).json({
            data: result.data,
            meta: result.meta,
        });
    } catch (err) {
        walletLogger.error(
            {
                operation: "list-transactions",
                status: "error",
                userId,
                error: err?.message,
                code: err?.code,
                durationMs: Date.now() - start,
            },
            "Failed to fetch transactions"
        );
        return next(err);
    }
}

/**
 * GET /v1/wallet/transactions/:id
 * Fetches a single owned transaction by UUID or reference_id (404 on missing/foreign).
 */
export async function getTransaction(req, res, next) {
    const start = Date.now();
    const userId = req.user?.id;

    try {
        const params = validateSchema(TransactionIdParamSchema, req.params ?? {}, "params");
        const walletService = req.walletService || getWalletService();
        const data = await walletService.getTransactionV1({
            userId,
            idOrReference: params.id,
        });

        walletLogger.info(
            {
                operation: "get-transaction",
                status: "success",
                userId,
                transactionId: data.id,
                durationMs: Date.now() - start,
            },
            "Transaction fetched"
        );

        return res.status(200).json({ data });
    } catch (err) {
        walletLogger.error(
            {
                operation: "get-transaction",
                status: "error",
                userId,
                error: err?.message,
                code: err?.code,
                durationMs: Date.now() - start,
            },
            "Failed to fetch transaction"
        );
        return next(err);
    }
}
