/**
 * Elements Peer Module — Entity-Owned Upload Policies
 *
 * Declarative, frozen per-request upload policy for element reference images,
 * constructed via the media peer module's `createUploadPolicy` factory.
 *
 * NOTE: `maxFilesPerRequest` is a per-request HTTP/upload limit only;
 * domain entity quotas (e.g. `ELEMENT_MAX_MEDIA = 6`) are enforced independently.
 */

import { createUploadPolicy } from "../media/tools.js";

export const ELEMENT_REFERENCE_UPLOAD_POLICY = createUploadPolicy({
    allowedTypes: ["image"],
    allowedMimeTypes: ["image/jpeg", "image/png", "image/webp", "image/avif"],
    maxVideoSize: 0,
    maxAudioSize: 0,
    maxFilesPerRequest: 6,
    maxImagePixels: 100 * 1000 * 1000,
    maxVideoDurationSec: 0,
    maxAudioDurationSec: 0,
    storageFolder: "element-references",
});
