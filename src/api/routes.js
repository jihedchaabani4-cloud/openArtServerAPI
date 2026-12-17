/**
 * Legacy `/api/*` Routing Aggregator (Phase-2 Cutover Pending Only)
 *
 * All Phase-1 core resources (`/auth`, `/projects`, `/folders`, `/trash`, `/media`,
 * `/assets`, `/characters`, `/elements`) have cut over directly to `/v1/*` (`src/api/v1/routes.js`),
 * and all legacy `/workflows`, `/v2/workflows`, `/v2/elements`, and `/workspace` routes are retired.
 *
 * Remaining Phase-2 routers mounted here until Phase 2 replaces them with `/v1/generations`,
 * `/v1/models`, `/v1/wallet`, and `/v1/billing`:
 * 1. #generation/api (images, video)
 * 2. #models/api (models)
 * 3. #billing/api (payments, wallet)
 * Plus infrastructure probes (/health, /ready).
 */

import express from "express";

// System 1: Generation (#generation/api — retained until Phase 2 /v1/generations)
import {
    imagesRouter,
    videoRouter,
} from "#generation/api";

// System 2: Models Management (#models/api — retained until Phase 2 /v1/models)
import { modelsRouter } from "#models/api";

// System 3: Billing & Wallet (#billing/api — retained until Phase 2 /v1/wallet & /v1/billing)
import {
    paymentsRouter,
    walletRouter,
} from "#billing/api";

// System-wide Infrastructure Probes
import healthRouter from "./probes/health.js";
import readyRouter from "./probes/ready.js";

const router = express.Router();

// ── Probes ───────────────────────────────────────────────────────────────────
router.use("/health",   healthRouter);
router.use("/ready",    readyRouter);

// ── System 1: Generation (Phase-2 pending) ───────────────────────────────────
router.use("/images",   imagesRouter);
router.use("/video",    videoRouter);

// ── System 2: Models Management (Phase-2 pending) ────────────────────────────
router.use("/models",   modelsRouter);

// ── System 3: Billing & Wallet (Phase-2 pending) ─────────────────────────────
router.use("/payments", paymentsRouter);
router.use("/wallet",   walletRouter);

export default router;
