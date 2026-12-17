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
import { v1PreUploadElementCapacityGuard } from "../internal/elements/middleware/elementUploadGuard.js";

export { createUploadMiddleware };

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
assetsRouter.get("/", assetsController.v1ListAssets);
assetsRouter.post("/", upload, assetsController.v1CreateAsset);
assetsRouter.get("/:id", assetsController.v1GetAsset);
assetsRouter.patch("/:id", assetsController.v1UpdateAsset);
assetsRouter.delete("/:id", assetsController.v1DeleteAsset);
assetsRouter.get("/:id/versions", assetsController.v1ListAssetVersions);
assetsRouter.post("/:id/versions", upload, assetsController.v1AttachAssetVersion);
assetsRouter.delete("/:id/versions/:media_id", assetsController.v1DeleteAssetVersion);
assetsRouter.post("/:id/versions/:media_id/detach", assetsController.v1DetachAssetVersion);

// ── /v1/characters (Standalone Characters — Pure Role: sheet | detail) ────────
charactersRouter.use(requireAuth);
charactersRouter.get("/", characterController.v1ListCharacters);
charactersRouter.post("/", uploadCharacterSheet, characterController.v1CreateCharacter);
charactersRouter.get("/:id", characterController.v1GetCharacter);
charactersRouter.patch("/:id", characterController.v1UpdateCharacter);
charactersRouter.delete("/:id", characterController.v1DeleteCharacter);
charactersRouter.post("/:id/media", uploadCharacterDetail, characterController.v1AddCharacterMedia);
charactersRouter.delete("/:id/media/:media_id", characterController.v1RemoveCharacterMedia);
charactersRouter.post("/:id/generate-sheet", characterController.v1GenerateCharacterSheet);

// ── /v1/elements (Standalone Elements — Pure is_cover, Flat Max 6) ────────────
elementsRouter.use(requireAuth);
elementsRouter.get("/", elementController.v1ListElements);
elementsRouter.post("/", elementController.v1CreateElement);
elementsRouter.get("/:id", elementController.v1GetElement);
elementsRouter.patch("/:id", elementController.v1UpdateElement);
elementsRouter.delete("/:id", elementController.v1DeleteElement);
elementsRouter.post(
    "/:id/media",
    v1PreUploadElementCapacityGuard,
    elementUpload,
    elementController.v1AddElementMedia
);
elementsRouter.delete("/:id/media/:media_id", elementController.v1RemoveElementMedia);
elementsRouter.post(
    "/:id/analyze",
    rateLimit("elementAnalysis"),
    elementController.v1AnalyzeElement
);
