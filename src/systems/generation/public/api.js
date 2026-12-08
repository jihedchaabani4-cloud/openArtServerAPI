/**
 * System 1: Generation & Workflows — Public API Gateway (#generation/api)
 *
 * Exposes Express HTTP routes for image generation, video generation,
 * prompt optimization, V2 workflows, and legacy workflow endpoints.
 * Isolates express web framework strictly to public/api.js per Rule 13.
 */

import express from "express";

import * as imageController from "../internal/controllers/imageController.js";
import * as videoController from "../internal/controllers/videoController.js";
import * as generationsQuery from "../internal/controllers/generationsQueryController.js";
import * as projectController from "../internal/controllers/projectController.js";
import * as generationsMutation from "../internal/controllers/generationsMutationController.js";

import { requireAuth, rateLimit } from "#identity/tools";
import { workflowsRouter as mediaWorkflowsRouter } from "#media/api";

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

// ── Workflows Run Inspection Router ────────────────────────────────
export const v2WorkflowsRouter = express.Router();
v2WorkflowsRouter.get("/health", (_req, res) => res.json({ engine: "v3", status: "ok" }));
v2WorkflowsRouter.post("/run", requireAuth, (_req, res) =>
    res.status(404).json({
        code: "ENDPOINT_DISABLED",
        message: "POST /api/v2/workflows/run is disabled. Use /api/images/generated or /api/video/generated.",
    })
);

// ── Workflows Router (V1 Library + temporary re-export shim for Assets CRUD) ──
export const workflowsRouter = express.Router();
workflowsRouter.use(requireAuth);

workflowsRouter.get("/library", generationsQuery.getUserLibrary);
workflowsRouter.get("/library/:workflow_id", generationsQuery.getLibraryWorkflowDetail);
workflowsRouter.get("/assets/:project_id", generationsQuery.getAssets);
workflowsRouter.get("/project-data/:project_id", projectController.getProjectData);
workflowsRouter.patch("/items/:id/like", generationsMutation.toggleLike);
workflowsRouter.delete("/items/:id", generationsMutation.deleteItem);
workflowsRouter.use(mediaWorkflowsRouter);
