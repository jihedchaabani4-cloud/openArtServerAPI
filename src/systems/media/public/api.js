/**
 * System 4: Media & Storage — Public HTTP Gateway (#media/api)
 *
 * Sealed `/v1` gateway exposing ONLY the 4 equal peer-module routers plus
 * `createUploadMiddleware`:
 *   - mediaRouter      (/v1/media)
 *   - assetsRouter     (/v1/assets)
 *   - charactersRouter (/v1/characters)
 *   - elementsRouter   (/v1/elements)
 *
 * Governed by Rules R1, R10, R13.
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
import * as mediaController from "../internal/media/controllers/mediaController.js";
import * as assetsController from "../internal/assets/controllers/assetsController.js";
import * as characterController from "../internal/characters/controllers/characterController.js";
import * as elementController from "../internal/elements/controllers/elementController.js";
import { preUploadElementCapacityGuard } from "../internal/elements/middleware/elementUploadGuard.js";
import { mediaOpenApiRoutes } from "../internal/media/schemas.js";
import { assetsOpenApiRoutes } from "../internal/assets/schemas.js";
import { charactersOpenApiRoutes } from "../internal/characters/schemas.js";
import { elementsOpenApiRoutes } from "../internal/elements/schemas.js";

export { createUploadMiddleware };
export const v1OpenApiRoutes = [
    ...mediaOpenApiRoutes,
    ...assetsOpenApiRoutes,
    ...charactersOpenApiRoutes,
    ...elementsOpenApiRoutes,
];

export const mediaRouter = Router();
export const assetsRouter = Router();
export const charactersRouter = Router();
export const elementsRouter = Router();

const upload = createUploadMiddleware(DEFAULT_UPLOAD_POLICY);
const uploadCharacterSheet = createUploadMiddleware(CHARACTER_SHEET_UPLOAD_POLICY);
const uploadCharacterDetail = createUploadMiddleware(CHARACTER_DETAIL_UPLOAD_POLICY);
const elementUpload = createUploadMiddleware(ELEMENT_REFERENCE_UPLOAD_POLICY);

// ── /v1/media (Pure Binary/URL Media Primitive) ───────────────────────────────
mediaRouter.use(requireAuth);
mediaRouter.get("/", mediaController.listMedia);
mediaRouter.post("/", upload, mediaController.createMedia);
mediaRouter.get("/:id", mediaController.getMedia);
mediaRouter.delete("/:id", mediaController.deleteMedia);

// ── /v1/assets (Versioned Creative Asset Containers) ──────────────────────────
assetsRouter.use(requireAuth);
assetsRouter.get("/", assetsController.listAssets);
assetsRouter.post("/", upload, assetsController.createAsset);
assetsRouter.get("/:id", assetsController.getAsset);
assetsRouter.patch("/:id", assetsController.updateAsset);
assetsRouter.delete("/:id", assetsController.deleteAsset);
assetsRouter.get("/:id/versions", assetsController.listAssetVersions);
assetsRouter.post("/:id/versions", upload, assetsController.attachAssetVersion);
assetsRouter.delete("/:id/versions/:media_id", assetsController.deleteAssetVersion);
assetsRouter.post("/:id/versions/:media_id/detach", assetsController.detachAssetVersion);

// ── /v1/characters (Standalone Characters — Pure Role: sheet | detail) ────────
charactersRouter.use(requireAuth);
charactersRouter.get("/", characterController.listCharacters);
charactersRouter.post("/", uploadCharacterSheet, characterController.createCharacter);
charactersRouter.get("/:id", characterController.getCharacter);
charactersRouter.patch("/:id", characterController.updateCharacter);
charactersRouter.delete("/:id", characterController.deleteCharacter);
charactersRouter.post("/:id/media", uploadCharacterDetail, characterController.addCharacterMedia);
charactersRouter.delete("/:id/media/:media_id", characterController.removeCharacterMedia);

// ── /v1/elements (Standalone Elements — Pure is_cover, Flat Max 6) ────────────
elementsRouter.use(requireAuth);
elementsRouter.get("/", elementController.listElements);
elementsRouter.post("/", elementController.createElement);
elementsRouter.get("/:id", elementController.getElement);
elementsRouter.patch("/:id", elementController.updateElement);
elementsRouter.delete("/:id", elementController.deleteElement);
elementsRouter.post(
    "/:id/media",
    preUploadElementCapacityGuard,
    elementUpload,
    elementController.addElementMedia
);
elementsRouter.delete("/:id/media/:media_id", elementController.removeElementMedia);
elementsRouter.post(
    "/:id/analyze",
    rateLimit("elementAnalysis"),
    elementController.analyzeElement
);
