/**
 * Express middleware that validates Element ownership and current element_media quota
 * BEFORE any file upload stream is consumed or buffered by multipart middleware.
 */

import { getElementMediaService } from "../services/serviceAccessor.js";

export function createPreUploadElementCapacityGuard(serviceGetter = getElementMediaService) {
    return async function preUploadElementCapacityGuard(req, res, next) {
        try {
            const elementId = req.params.id;
            const userId = req.user?.id;
            const service = typeof serviceGetter === "function" ? serviceGetter() : serviceGetter;
            await service.assertUploadAllowed({ elementId, userId, incomingCount: 1 });
            return next();
        } catch (err) {
            const isServerFault =
                err?.category === "SERVER_FAULT" ||
                (typeof err?.statusCode === "number" && err.statusCode >= 500);
            const isKnownClientErr =
                !isServerFault &&
                (
                    (typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500) ||
                    err?.errorCode === "NOT_FOUND" ||
                    err?.errorCode === "LIMIT_EXCEEDED" ||
                    err?.errorCode === "QUOTA_EXCEEDED" ||
                    err?.errorCode === "VALIDATION_ERROR"
                );
            const statusCode = isKnownClientErr
                ? (err?.statusCode || (err?.errorCode === "NOT_FOUND" ? 404 : 400))
                : 500;
            return res.status(statusCode).json({
                error: true,
                code: statusCode >= 500 ? "INTERNAL_ERROR" : (err?.errorCode || err?.code || "LIMIT_EXCEEDED"),
                message: statusCode >= 500 ? "Internal server error" : (err?.message || "Upload validation failed"),
                details: statusCode >= 500 ? null : (err?.details || null),
            });
        }
    };
}

export function createV1PreUploadElementCapacityGuard(serviceGetter = getElementMediaService) {
    return async function v1PreUploadElementCapacityGuard(req, res, next) {
        try {
            const elementId = req.params?.id || req.params?.elementId;
            const userId = req.user?.id;
            const service = typeof serviceGetter === "function" ? serviceGetter() : serviceGetter;
            await service.assertUploadAllowed({ elementId, userId, incomingCount: 1 });
            return next();
        } catch (err) {
            return next(err);
        }
    };
}

export const preUploadElementCapacityGuard = createPreUploadElementCapacityGuard();
export const v1PreUploadElementCapacityGuard = createV1PreUploadElementCapacityGuard();
