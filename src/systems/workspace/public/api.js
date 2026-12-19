/**
 * Unified Workspace System — Public HTTP API Gateway (#workspace/api) (ADR-0019)
 *
 * Sealed HTTP gateway exposing all 7 canonical `/v1` Express routers, `createUploadMiddleware`,
 * and compiled `v1OpenApiRoutes` (0 `#identity/tools` imports — Rule R19):
 *   - projectsRouter   (`/v1/projects`)
 *   - foldersRouter    (`/v1/folders`)
 *   - trashRouter      (`/v1/trash`)
 *   - mediaRouter      (`/v1/media`)
 *   - assetsRouter     (`/v1/assets`)
 *   - charactersRouter (`/v1/characters`)
 *   - elementsRouter   (`/v1/elements`)
 *
 * Isolates Express strictly to `public/api.js` (Rule R13) and delegates auth/rate-limiting
 * through named lazy wrappers in `internal/httpAuth.js` (Rule R19).
 */

import express from "express";
import { requireAuth, rateLimit } from "../internal/httpAuth.js";

import { createUploadMiddleware } from "../internal/media/middleware/uploadMiddleware.js";
import { DEFAULT_UPLOAD_POLICY } from "../internal/media/tools.js";
import {
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
} from "../internal/characters/tools.js";
import { ELEMENT_REFERENCE_UPLOAD_POLICY } from "../internal/elements/tools.js";
import { preUploadElementCapacityGuard } from "../internal/elements/middleware/elementUploadGuard.js";

import * as projectsController from "../internal/projects/controllers/projectsController.js";
import * as foldersController from "../internal/folders/controllers/foldersController.js";
import * as trashController from "../internal/trash/controllers/trashController.js";
import * as mediaController from "../internal/media/controllers/mediaController.js";
import * as assetsController from "../internal/assets/controllers/assetsController.js";
import * as characterController from "../internal/characters/controllers/characterController.js";
import * as elementController from "../internal/elements/controllers/elementController.js";

import { projectsOpenApiRoutes } from "../internal/projects/schemas.js";
import { foldersOpenApiRoutes } from "../internal/folders/schemas.js";
import { trashOpenApiRoutes } from "../internal/trash/schemas.js";
import { mediaOpenApiRoutes } from "../internal/media/schemas.js";
import { assetsOpenApiRoutes } from "../internal/assets/schemas.js";
import { charactersOpenApiRoutes } from "../internal/characters/schemas.js";
import { elementsOpenApiRoutes } from "../internal/elements/schemas.js";

export { createUploadMiddleware };

// Preserves exact canonical route order for byte-identical OpenAPI 3.1 / Postman generation
export const v1OpenApiRoutes = [
    ...projectsOpenApiRoutes,
    ...foldersOpenApiRoutes,
    ...trashOpenApiRoutes,
    ...mediaOpenApiRoutes,
    ...assetsOpenApiRoutes,
    ...charactersOpenApiRoutes,
    ...elementsOpenApiRoutes,
];

const upload = createUploadMiddleware(DEFAULT_UPLOAD_POLICY);
const uploadCharacterSheet = createUploadMiddleware(CHARACTER_SHEET_UPLOAD_POLICY);
const uploadCharacterDetail = createUploadMiddleware(CHARACTER_DETAIL_UPLOAD_POLICY);
const elementUpload = createUploadMiddleware(ELEMENT_REFERENCE_UPLOAD_POLICY);

// ── Projects Router (/v1/projects) ───────────────────────────────────────────
export const projectsRouter = express.Router();
projectsRouter.use(requireAuth);

projectsRouter.get("/", projectsController.listProjects);
projectsRouter.post("/", projectsController.createProject);
projectsRouter.get("/:id", projectsController.getProject);
projectsRouter.patch("/:id", projectsController.updateProject);
projectsRouter.delete("/:id", projectsController.deleteProject);

// ── Folders Router (/v1/folders) ─────────────────────────────────────────────
export const foldersRouter = express.Router();
foldersRouter.use(requireAuth);

foldersRouter.get("/", foldersController.listFolders);
foldersRouter.post("/", rateLimit("folderWrite"), foldersController.createFolder);
foldersRouter.get("/:id", foldersController.getFolder);
foldersRouter.patch("/:id", rateLimit("folderWrite"), foldersController.updateFolder);
foldersRouter.delete("/:id", rateLimit("folderWrite"), foldersController.deleteFolder);

// ── Trash Router (/v1/trash — Asset-Only Soft-Delete per ADR-0018) ───────────
export const trashRouter = express.Router();
trashRouter.use(requireAuth);

trashRouter.get("/", trashController.listTrash);
trashRouter.post("/restore", trashController.restoreTrashBulk);
trashRouter.post("/:asset_id/restore", trashController.restoreTrashOne);
trashRouter.delete("/", rateLimit("bulkDelete"), trashController.deleteTrashBulk);
trashRouter.delete("/:asset_id", rateLimit("bulkDelete"), trashController.deleteTrashOne);

// ── Media Router (/v1/media — Pure Binary/URL Media Primitive) ───────────────
export const mediaRouter = express.Router();
mediaRouter.use(requireAuth);

mediaRouter.get("/", mediaController.listMedia);
mediaRouter.post("/", upload, mediaController.createMedia);
mediaRouter.get("/:id", mediaController.getMedia);
mediaRouter.delete("/:id", mediaController.deleteMedia);

// ── Assets Router (/v1/assets — Versioned Creative Asset Containers) ─────────
export const assetsRouter = express.Router();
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

// ── Characters Router (/v1/characters — Pure Role: sheet | detail) ───────────
export const charactersRouter = express.Router();
charactersRouter.use(requireAuth);

charactersRouter.get("/", characterController.listCharacters);
charactersRouter.post("/", uploadCharacterSheet, characterController.createCharacter);
charactersRouter.get("/:id", characterController.getCharacter);
charactersRouter.patch("/:id", characterController.updateCharacter);
charactersRouter.delete("/:id", characterController.deleteCharacter);
charactersRouter.post("/:id/media", uploadCharacterDetail, characterController.addCharacterMedia);
charactersRouter.delete("/:id/media/:media_id", characterController.removeCharacterMedia);

// ── Elements Router (/v1/elements — Pure is_cover, Flat Max 6) ───────────────
export const elementsRouter = express.Router();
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
