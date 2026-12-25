/**
 * Headless Developer Platform Router (`/v1/*`)
 *
 * Exclusively mounts clean `/v1` HTTP routers from active HTTP-facing Business Systems'
 * `public/api.js` gateways, wrapped with standard `/v1` headers, 24h Redis `Idempotency-Key`
 * middleware on mutating generation routes, 404 handler, and canonical `{ error }`
 * error handler.
 *
 * System 3 (`billing`) is intentionally dormant and unwired per ADR-0018.
 * Governed by Rules R1, R10, R13, R17.
 */

import express from "express";

import { requireAuth } from "#identity/tools";
import { authRouter } from "#identity/api";
import {
    projectsRouter,
    foldersRouter,
    trashRouter,
    mediaRouter,
    assetsRouter,
    charactersRouter,
    elementsRouter,
} from "#workspace/api";
import { generationsRouter } from "#generation/api";
import { modelsRouter } from "#models/api";
import { flowsRouter } from "./flows/flowsRouter.js";

import { v1Headers } from "./middleware/v1Headers.js";
import { idempotencyMiddleware } from "./middleware/idempotency.js";
import { v1NotFoundHandler, v1ErrorHandler } from "./middleware/v1ErrorHandler.js";
import docsRouter from "../docs/router.js";

const v1Router = express.Router();

function postOnlyIdempotency(req, res, next) {
    if (req.method !== "POST") return next();
    return idempotencyMiddleware(req, res, next);
}

// Scoped sub-router prevents path-specific middleware from bleeding across sibling mounts
const generationsMount = express.Router();
generationsMount.use(requireAuth, postOnlyIdempotency, generationsRouter);

// Standard `/v1` response headers (`X-API-Version`, `X-Content-Type-Options`)
v1Router.use(v1Headers);

// ── System 5: Identity (/v1/auth) ────────────────────────────────────────────
v1Router.use("/auth",        authRouter);

// ── Unified Workspace System (/v1/projects, /v1/folders, /v1/trash, /v1/media, /v1/assets, /v1/characters, /v1/elements) ──
v1Router.use("/projects",    projectsRouter);
v1Router.use("/folders",     foldersRouter);
v1Router.use("/trash",       trashRouter);
v1Router.use("/media",       mediaRouter);
v1Router.use("/assets",      assetsRouter);
v1Router.use("/characters",  charactersRouter);
v1Router.use("/elements",    elementsRouter);

// ── System 1: Unified Async Generations (/v1/generations) ────────────────────
v1Router.use("/generations", generationsMount);

// ── System 2: Models Discovery & Pricing (/v1/models) ────────────────────────
v1Router.use("/models",      modelsRouter);

// ── System 7: Flow Engine Direct-Run Test Adapter (/v1/flows) ────────────────
v1Router.use("/flows",       flowsRouter);

// ── Interactive OpenAPI 3.1 Spec & Scalar Docs (/v1/openapi.json, /v1/docs) ──
v1Router.use(docsRouter);

// ── Terminal `/v1` 404 & Canonical Error Envelope Handlers ───────────────────
v1Router.use(v1NotFoundHandler);
v1Router.use(v1ErrorHandler);

export default v1Router;
