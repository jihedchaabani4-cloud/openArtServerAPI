/**
 * Express middleware that validates Element ownership and current element_media quota
 * BEFORE any file upload stream is consumed or buffered by multipart middleware.
 */

import { getElementMediaService } from "../services/serviceAccessor.js";

export function createPreUploadElementCapacityGuard(serviceGetter = getElementMediaService) {
    return async function preUploadElementCapacityGuard(req, res, next) {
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
