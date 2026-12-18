/**
 * System 1: Generation & Workflows — Public API Gateway (#generation/api)
 *
 * Sealed `/v1/generations` gateway exposing ONLY `generationsRouter`.
 * Legacy `imagesRouter` and `videoRouter` are retired in Phase 2.
 * Isolates Express strictly to `public/api.js` per Rule R13.
 */

import express from "express";

import * as generationsV1Controller from "../internal/controllers/generationsV1Controller.js";
import { requireAuth, rateLimit } from "#identity/tools";
export { v1OpenApiRoutes } from "../internal/schemas/v1OpenApiRoutes.js";

// ── Unified /v1/generations Router ───────────────────────────────────────────
export const generationsRouter = express.Router();
generationsRouter.use(requireAuth);
generationsRouter.post("/", rateLimit("imageGeneration"), generationsV1Controller.createGeneration);
generationsRouter.get("/", generationsV1Controller.listGenerations);
generationsRouter.get("/:id", generationsV1Controller.getGeneration);
generationsRouter.post("/:id/cancel", generationsV1Controller.cancelGeneration);
