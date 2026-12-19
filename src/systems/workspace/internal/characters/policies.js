/**
 * Characters Peer Module — Entity-Owned Upload Policies
 *
 * Declarative, frozen per-request upload policies for character sheets and detail images,
 * constructed via the media peer module's `createUploadPolicy` factory.
 *
 * NOTE: `maxFilesPerRequest` is a per-request HTTP/upload limit only;
 * domain entity quotas (e.g. `CHARACTER_MAX_DETAIL_MEDIA = 5`) are enforced independently.
 */

import { createUploadPolicy } from "../media/tools.js";

const CHARACTER_IMAGE_BASE_OVERRIDES = {
    allowedTypes: ["image"],
    allowedMimeTypes: ["image/jpeg", "image/png", "image/webp", "image/avif"],
    maxVideoSize: 0,
    maxAudioSize: 0,
    maxImagePixels: 100 * 1000 * 1000,
    maxVideoDurationSec: 0,
    maxAudioDurationSec: 0,
};

export const CHARACTER_SHEET_UPLOAD_POLICY = createUploadPolicy({
    ...CHARACTER_IMAGE_BASE_OVERRIDES,
    maxFilesPerRequest: 1,
    storageFolder: "character-sheets",
});

export const CHARACTER_DETAIL_UPLOAD_POLICY = createUploadPolicy({
    ...CHARACTER_IMAGE_BASE_OVERRIDES,
    maxFilesPerRequest: 5,
    storageFolder: "character-details",
});
