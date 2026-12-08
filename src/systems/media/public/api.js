/**
 * System 4: Media & Storage — Public HTTP Gateway (Rule 1, Rule 3, Rule 4, Rule 13)
 *
 * Sealed gateway exposing ONLY mediaIngestRouter, assetsRouter, workflowsRouter, charactersRouter, elementRoutes, and createUploadMiddleware.
 */

import { Router } from "express";
import multer from "multer";
import { createLogger } from "#shared";
import { requireAuth, rateLimit } from "#identity/tools";
import {
    DEFAULT_UPLOAD_POLICY,
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
    ELEMENT_REFERENCE_UPLOAD_POLICY,
    resolveMiddlewarePolicy,
} from "../internal/core/ingestion/UploadPolicy.js";
import { createSizeLimitedMemoryStorage } from "../internal/core/ingestion/sizeLimitedStorage.js";
import { ValidationError } from "../internal/errors.js";
import {
    handleMediaIngest,
    handleAssetUpload,
    handleDeleteMedia,
    handleMoveToFolder,
} from "../internal/core/controllers/mediaController.js";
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
    setElementPrimaryMedia,
    analyzeElement,
    buildPrompt,
} from "../internal/elements/controllers/elementController.js";
import { preUploadElementCapacityGuard } from "../internal/elements/middleware/elementUploadGuard.js";
import * as workflowsController from "../internal/assets/controllers/workflowsController.js";

const uploadMiddlewareLogger = createLogger("upload-middleware");

function createMimeFileFilter(allowedMimeTypes) {
    return (_req, file, cb) => {
        if (allowedMimeTypes && !allowedMimeTypes.includes(file.mimetype)) {
            return cb(
                new ValidationError(`Unsupported file type: ${file.mimetype}`, {
                    statusCode: 415,
                    code: "UNSUPPORTED_MEDIA_TYPE",
                })
            );
        }
        cb(null, true);
    };
}

function sendMiddlewareError(err, req, res, next, resolvedPolicy) {
    if (err.code === "LIMIT_FILE_SIZE" || err.statusCode === 413) {
        const isImage =
            err.message?.toLowerCase().includes("image") ||
            req.file?.mimetype?.startsWith("image/");
        const limitMB =
            isImage && resolvedPolicy.imageLimit
                ? (resolvedPolicy.imageLimit / (1024 * 1024)).toFixed(0)
                : (resolvedPolicy.maxSizeBytes / (1024 * 1024)).toFixed(0);

        return res.status(413).json({
            ok: false,
            code: "PAYLOAD_TOO_LARGE",
            message: isImage
                ? `Image file exceeds maximum allowed size of ${limitMB}MB`
                : err.message || "File exceeds maximum allowed size",
        });
    }

    if (err.name === "MulterError" || err instanceof multer.MulterError) {
        uploadMiddlewareLogger.warn(
            {
                event: "upload.multer_validation_error",
                multerCode: err.code,
                userId: req.user?.id,
                projectId: req.body?.project_id || req.body?.projectId,
            },
            `[UPLOAD] Multer validation rejected: ${err.code}`
        );

        return res.status(400).json({
            ok: false,
            code: "VALIDATION_ERROR",
            message: err.message || "Invalid upload request",
        });
    }

    if (err.code === "UNSUPPORTED_MEDIA_TYPE" || err.statusCode === 415) {
        return res.status(415).json({
            ok: false,
            code: "UNSUPPORTED_MEDIA_TYPE",
            message: err.message || "Unsupported file type",
        });
    }

    if (err.statusCode === 429) {
        return res.status(429).json({
            ok: false,
            code: "TOO_MANY_CONCURRENT_UPLOADS",
            message: err.message,
        });
    }

    if (err.statusCode === 503) {
        return res.status(503).json({
            ok: false,
            code: "SERVICE_UNAVAILABLE",
            message: err.message,
        });
    }

    return next(err);
}

export function createUploadMiddleware(policyOrPurpose = "default", fieldName = "file", options = {}) {
    const resolvedPolicy = resolveMiddlewarePolicy(policyOrPurpose);

    const storage = createSizeLimitedMemoryStorage({
        imageLimit: resolvedPolicy.imageLimit,
        videoLimit: resolvedPolicy.videoLimit,
        defaultLimit: resolvedPolicy.maxSizeBytes,
        allowedMimeTypes: resolvedPolicy.streamAllowedMimeTypes,
        maxInFlightBytes: options.maxInFlightBytes || null,
    });

    const upload = multer({
        storage,
        limits: { fileSize: resolvedPolicy.maxSizeBytes },
        fileFilter: createMimeFileFilter(resolvedPolicy.allowedMimeTypes),
    });

    const singleHandler = upload.single(fieldName);

    return (req, res, next) => {
        singleHandler(req, res, (err) => {
            if (err) {
                return sendMiddlewareError(err, req, res, next, resolvedPolicy);
            }

            if (req.file) {
                const effectiveMime = req.file.detectedMimetype || req.file.mimetype || "";
                if (
                    effectiveMime.startsWith("image/") &&
                    resolvedPolicy.imageLimit &&
                    req.file.size > resolvedPolicy.imageLimit
                ) {
                    const sizeErr = new ValidationError("Image file exceeds maximum allowed size", {
                        statusCode: 413,
                        code: "LIMIT_FILE_SIZE",
                    });
                    return sendMiddlewareError(sizeErr, req, res, next, resolvedPolicy);
                }
            }

            return next();
        });
    };
}

export const assetsRouter = Router();
export const mediaIngestRouter = Router();
export const workflowsRouter = Router();

const upload = createUploadMiddleware(DEFAULT_UPLOAD_POLICY);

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
const uploadCharacterSheet = createUploadMiddleware(CHARACTER_SHEET_UPLOAD_POLICY);
const uploadCharacterDetail = createUploadMiddleware(CHARACTER_DETAIL_UPLOAD_POLICY);

export const charactersRouter = Router();

charactersRouter.use(requireAuth);

/**
 * @route POST /api/characters/create
 * @route POST /api/characters
 */
charactersRouter.post("/create", uploadCharacterSheet, characterController.createCharacter);
charactersRouter.post("/", uploadCharacterSheet, characterController.createCharacter);
charactersRouter.post("/character", uploadCharacterSheet, characterController.createCharacter);

/**
 * @route POST /api/characters/generate-description
 */
charactersRouter.post(
    "/generate-description",
    rateLimit("characterDescription"),
    characterController.generateCharacterDescription
);

/**
 * @route PATCH /api/characters/:characterId
 */
charactersRouter.patch("/:characterId", characterController.updateCharacter);
charactersRouter.delete("/:characterId", characterController.deleteCharacter);

/**
 * @route POST /api/characters/:characterId/generate-sheet
 */
charactersRouter.post("/:characterId/generate-sheet", characterController.generateCharacterSheet);

/**
 * @route POST   /api/characters/:characterId/media
 * @route DELETE /api/characters/:characterId/media/:mediaId
 * @route POST   /api/characters/:characterId/sheet-media
 * @route POST   /api/characters/:characterId/upload
 */
charactersRouter.post("/:characterId/media", uploadCharacterDetail, characterController.addMediaToCharacter);
charactersRouter.delete("/:characterId/media/:mediaId", characterController.removeMediaFromCharacter);
charactersRouter.post("/:characterId/sheet-media", uploadCharacterSheet, characterController.setCharacterSheetMedia);
charactersRouter.post("/:characterId/upload", uploadCharacterSheet, characterController.uploadCharacterMedia);

// /api/v2/elements
export const elementRoutes = Router();
const elementUpload = createUploadMiddleware(ELEMENT_REFERENCE_UPLOAD_POLICY);

elementRoutes.use(requireAuth);
elementRoutes.post("/", createElement);
elementRoutes.post("/analyze", rateLimit("elementAnalysis"), analyzeElement);
elementRoutes.get("/project/:projectId", listProjectElements);
elementRoutes.post("/build-prompt", buildPrompt);
elementRoutes.post("/:id/images", preUploadElementCapacityGuard, elementUpload, addImageToElement);
elementRoutes.delete("/:id/images/:mediaId", removeImageFromElement);
elementRoutes.patch("/:id/like", toggleElementLike);
elementRoutes.patch("/:id/primary-media", setElementPrimaryMedia);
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
