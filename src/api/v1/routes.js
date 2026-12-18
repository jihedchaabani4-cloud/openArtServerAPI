/**
 * Headless Developer Platform Router (`/v1/*`)
 *
 * Exclusively mounts clean `/v1` HTTP routers from all 6 HTTP-facing Business Systems'
 * `public/api.js` gateways, wrapped with standard `/v1` headers, 24h Redis `Idempotency-Key`
 * middleware on mutating billing/generation routes, 404 handler, and canonical `{ error }`
 * error handler.
 *
 * Governed by Rules R1, R10, R13, R17.
 */

import express from "express";

import { requireAuth } from "#identity/tools";
import { authRouter } from "#identity/api";
import { projectsRouter, foldersRouter, trashRouter } from "#workspace/api";
import {
    mediaRouter,
    assetsRouter,
    charactersRouter,
    elementsRouter,
} from "#media/api";
import { generationsRouter } from "#generation/api";
import { modelsRouter } from "#models/api";
import { walletRouter, billingRouter } from "#billing/api";

import { v1Headers } from "./middleware/v1Headers.js";
import { idempotencyMiddleware } from "./middleware/idempotency.js";
import { v1NotFoundHandler, v1ErrorHandler } from "./middleware/v1ErrorHandler.js";

const v1Router = express.Router();

function postOnlyIdempotency(req, res, next) {
    if (req.method !== "POST") return next();
    return idempotencyMiddleware(req, res, next);
}

function checkoutIdempotency(req, res, next) {
    if (req.method === "POST" && (req.path === "/checkout" || req.path === "/checkout/")) {
        return requireAuth(req, res, (err) => {
            if (err) return next(err);
            return idempotencyMiddleware(req, res, next);
        });
    }
    return next();
}

// Scoped sub-routers prevent path-specific middleware from bleeding across sibling mounts
const generationsMount = express.Router();
generationsMount.use(requireAuth, postOnlyIdempotency, generationsRouter);

const billingMount = express.Router();
billingMount.use(checkoutIdempotency, billingRouter);

// Standard `/v1` response headers (`X-API-Version`, `X-Content-Type-Options`)
v1Router.use(v1Headers);

// ── System 5: Identity (/v1/auth) ────────────────────────────────────────────
v1Router.use("/auth",        authRouter);

// ── System 6: Workspace (/v1/projects, /v1/folders, /v1/trash) ───────────────
v1Router.use("/projects",    projectsRouter);
v1Router.use("/folders",     foldersRouter);
v1Router.use("/trash",       trashRouter);

// ── System 4: Media & Media-Bearing Entities ─────────────────────────────────
v1Router.use("/media",       mediaRouter);
v1Router.use("/assets",      assetsRouter);
v1Router.use("/characters",  charactersRouter);
v1Router.use("/elements",    elementsRouter);

// ── System 1: Unified Async Generations (/v1/generations) ────────────────────
v1Router.use("/generations", generationsMount);

// ── System 2: Models Discovery & Pricing (/v1/models) ────────────────────────
v1Router.use("/models",      modelsRouter);

// ── System 3: Wallet & Billing (/v1/wallet, /v1/billing) ─────────────────────
v1Router.use("/wallet",      walletRouter);
v1Router.use("/billing",     billingMount);

// ── Terminal `/v1` 404 & Canonical Error Envelope Handlers ───────────────────
v1Router.use(v1NotFoundHandler);
v1Router.use(v1ErrorHandler);

export default v1Router;
