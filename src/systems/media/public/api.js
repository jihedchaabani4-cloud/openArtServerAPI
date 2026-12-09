/**
 * System 4: Media & Storage — Public HTTP Gateway (Rule 1, Rule 3, Rule 4, Rule 13)
 *
 * Sealed gateway exposing ONLY assetsRouter, charactersRouter, createUploadMiddleware,
 * elementRoutes, mediaIngestRouter, and workflowsRouter.
 */

import { Router } from "express";
import { requireAuth, rateLimit } from "#identity/tools";
import { createUploadMiddleware } from "../internal/media/middleware/uploadMiddleware.js";
import { DEFAULT_UPLOAD_POLICY } from "../internal/media/tools.js";
import {
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
} from "../internal/characters/tools.js";
import { ELEMENT_REFERENCE_UPLOAD_POLICY } from "../internal/elements/tools.js";
import {
    handleMediaIngest,
    handleAssetUpload,
    handleDeleteMedia,
    handleMoveToFolder,
} from "../internal/assets/controllers/assetMediaController.js";
import * as workflowsController from "../internal/assets/controllers/workflowsController.js";
import * as characterController from "../internal/characters/controllers/characterController.js";
import {
    createElement,
    listProjectElements,
    getElementById,
    deleteElement,
    addImageToElement,
    removeImageFromElement,
    updateElement,
    toggleElementLike,
    setElementCover,
    analyzeElement,
    buildPrompt,
} from "../internal/elements/controllers/elementController.js";
import { preUploadElementCapacityGuard } from "../internal/elements/middleware/elementUploadGuard.js";

export { createUploadMiddleware };

export const assetsRouter = Router();
export const mediaIngestRouter = Router();
export const workflowsRouter = Router();
export const charactersRouter = Router();
export const elementRoutes = Router();

const upload = createUploadMiddleware(DEFAULT_UPLOAD_POLICY);
const uploadCharacterSheet = createUploadMiddleware(CHARACTER_SHEET_UPLOAD_POLICY);
const uploadCharacterDetail = createUploadMiddleware(CHARACTER_DETAIL_UPLOAD_POLICY);
const elementUpload = createUploadMiddleware(ELEMENT_REFERENCE_UPLOAD_POLICY);

// /api/assets
assetsRouter.use(requireAuth);
assetsRouter.post("/upload", upload, handleAssetUpload);
assetsRouter.patch("/:assetId/folder", handleMoveToFolder);
// Temporary compatibility alias for my-app raw media deletion; canonical endpoint is DELETE /api/media/:id
assetsRouter.delete("/:id", handleDeleteMedia);

// /api/media
mediaIngestRouter.use(requireAuth);
mediaIngestRouter.post("/ingest", upload, handleMediaIngest);
mediaIngestRouter.delete("/:id", handleDeleteMedia);

// /api/characters
charactersRouter.use(requireAuth);
charactersRouter.post("/create", uploadCharacterSheet, characterController.createCharacter);
charactersRouter.post("/", uploadCharacterSheet, characterController.createCharacter);
charactersRouter.post("/character", uploadCharacterSheet, characterController.createCharacter);
charactersRouter.post(
    "/generate-description",
    rateLimit("characterDescription"),
    characterController.generateCharacterDescription
);
charactersRouter.patch("/:characterId", characterController.updateCharacter);
charactersRouter.delete("/:characterId", characterController.deleteCharacter);
charactersRouter.post("/:characterId/generate-sheet", characterController.generateCharacterSheet);
charactersRouter.post("/:characterId/media", uploadCharacterDetail, characterController.addMediaToCharacter);
charactersRouter.delete("/:characterId/media/:mediaId", characterController.removeMediaFromCharacter);
charactersRouter.post("/:characterId/sheet-media", uploadCharacterSheet, characterController.setCharacterSheetMedia);
charactersRouter.post("/:characterId/upload", uploadCharacterSheet, characterController.uploadCharacterMedia);

// /api/v2/elements
elementRoutes.use(requireAuth);
elementRoutes.post("/", createElement);
elementRoutes.post("/analyze", rateLimit("elementAnalysis"), analyzeElement);
elementRoutes.get("/project/:projectId", listProjectElements);
elementRoutes.post("/build-prompt", buildPrompt);
elementRoutes.post("/:id/images", preUploadElementCapacityGuard, elementUpload, addImageToElement);
elementRoutes.delete("/:id/images/:mediaId", removeImageFromElement);
elementRoutes.patch("/:id/like", toggleElementLike);
elementRoutes.patch("/:id/cover", setElementCover);
elementRoutes.get("/:id", getElementById);
elementRoutes.patch("/:id", updateElement);
elementRoutes.delete("/:id", deleteElement);

// /api/workflows (Assets CRUD & asset-media mutations)
workflowsRouter.use(requireAuth);
workflowsRouter.get("/workflow-by-media/:media_id", workflowsController.getWorkflowByMedia);
workflowsRouter.post("/detach-media", workflowsController.detachMediaToNewWorkflow);
workflowsRouter.patch("/workflows/like", workflowsController.bulkToggleLike);
workflowsRouter.delete("/workflows", workflowsController.bulkDeleteWorkflows);
workflowsRouter.patch("/workflows/:id", workflowsController.patchWorkflow);
workflowsRouter.patch("/:id", workflowsController.patchWorkflow);
workflowsRouter.patch("/workflows/:id/like", workflowsController.toggleLike);
workflowsRouter.patch("/workflows/:id/primary-media", workflowsController.setPrimaryMedia);
workflowsRouter.delete("/workflows/:id", workflowsController.deleteWorkflow);
workflowsRouter.delete("/:id", workflowsController.deleteWorkflow);
workflowsRouter.delete("/media/:media_id", workflowsController.deleteMedia);
