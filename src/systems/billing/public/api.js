/**
 * System 3: Billing & Wallet — Public HTTP Gateway (Rule R1, Rule R13)
 *
 * @description Sealed Express gateway mounting ONLY walletRouter (/v1/wallet)
 * and billingRouter (/v1/billing). Legacy paymentsRouter is retired.
 */

import express from "express";
import { getWalletService } from "../internal/services/serviceAccessor.js";
import { requireAuth, walletRateLimit } from "#identity/tools";
import {
    getCreditPackages,
    createCheckout,
    listPurchases,
    handleWebhook,
} from "../internal/controllers/paymentsController.js";
import {
    getWalletSummary,
    listTransactions,
    getTransaction,
} from "../internal/controllers/walletController.js";

function noStore(_req, res, next) {
    res.setHeader("Cache-Control", "no-store");
    next();
}

// ── Wallet Router (/v1/wallet) ─────────────────────────────────────
export const walletRouter = express.Router();
walletRouter.use(noStore);
walletRouter.use((req, _res, next) => {
    if (!req.walletService) req.walletService = getWalletService();
    next();
});
walletRouter.use(requireAuth);
walletRouter.use(walletRateLimit({ max: 30, windowSec: 60 }));
walletRouter.get("/", getWalletSummary);
walletRouter.get("/transactions", listTransactions);
walletRouter.get("/transactions/:id", getTransaction);

// ── Billing Router (/v1/billing) ───────────────────────────────────
export const billingRouter = express.Router();
billingRouter.get("/packages", getCreditPackages);
billingRouter.post("/checkout", noStore, requireAuth, createCheckout);
billingRouter.get("/purchases", noStore, requireAuth, listPurchases);
billingRouter.post(
    "/webhooks/lemonsqueezy",
    noStore,
    express.raw({ type: "application/json", limit: "1mb" }),
    handleWebhook
);
