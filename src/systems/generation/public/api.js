/**
 * System 1: Generation & Workflows — Public API Gateway (#generation/api)
 *
 * Exposes Express HTTP routes for image and video generation (retained until
 * Phase 2 replaces them with unified `/v1/generations`).
 * Legacy `/api/workflows/*` and `/api/v2/workflows/*` routes are retired in Phase 1.
 * Isolates express web framework strictly to public/api.js per Rule 13.
 */

import express from "express";

import * as imageController from "../internal/controllers/imageController.js";
import * as videoController from "../internal/controllers/videoController.js";

import { requireAuth, rateLimit } from "#identity/tools";

// ── Images Router ──────────────────────────────────────────────────
export const imagesRouter = express.Router();
imagesRouter.post("/generated", requireAuth, rateLimit("imageGeneration"), imageController.generateImage);
imagesRouter.post("/relight", requireAuth, rateLimit("imageGeneration"), imageController.relightImage);
imagesRouter.post("/angles", requireAuth, rateLimit("imageGeneration"), imageController.changeImageAngle);
imagesRouter.post("/remove-background", requireAuth, rateLimit("imageGeneration"), imageController.removeImageBackground);
imagesRouter.post("/edit", requireAuth, rateLimit("imageGeneration"), imageController.editImage);

// ── Video Router ───────────────────────────────────────────────────
export const videoRouter = express.Router();
videoRouter.post("/generated", requireAuth, rateLimit("videoGeneration"), videoController.generateVideo);
