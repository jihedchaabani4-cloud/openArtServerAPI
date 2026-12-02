/**
 * UploadPolicy
 * Declarative, frozen per-request upload policy presets (ADR-0012).
 *
 * NOTE: maxFilesPerRequest is a per-request HTTP/upload limit only.
 * It is strictly distinct from domain entity quotas (ELEMENT_MAX_MEDIA = 6
 * and CHARACTER_MAX_DETAIL_MEDIA = 5), even where the numbers match.
 */

const MB = 1024 * 1024;

export const DEFAULT_AUDIO_MIMES = Object.freeze([
    "audio/mpeg",
    "audio/wav",
    "audio/x-wav",
    "audio/mp4",
    "audio/x-m4a",
    "audio/ogg",
    "audio/flac",
    "audio/aac",
    "audio/webm",
]);

export const DEFAULT_MAX_AUDIO_SIZE = 50 * MB;
export const DEFAULT_MAX_AUDIO_DURATION_SEC = 600;

function freezePolicy(policy) {
    if (Array.isArray(policy.allowedTypes)) {
        Object.freeze(policy.allowedTypes);
    }
    if (Array.isArray(policy.allowedMimeTypes)) {
        Object.freeze(policy.allowedMimeTypes);
    }
    if (policy.storageFolder && typeof policy.storageFolder === "object") {
        Object.freeze(policy.storageFolder);
    }
    return Object.freeze(policy);
}

export const DEFAULT_UPLOAD_POLICY = freezePolicy({
    allowedTypes: ["image", "video", "audio"],
    allowedMimeTypes: [
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif",
        "image/avif",
        "video/mp4",
        "video/webm",
        "video/quicktime",
        ...DEFAULT_AUDIO_MIMES,
    ],
    maxImageSize: 20 * MB,
    maxVideoSize: 100 * MB,
    maxAudioSize: DEFAULT_MAX_AUDIO_SIZE,
    maxFilesPerRequest: 1,
    maxImagePixels: 200 * 1000 * 1000,
    maxDimensionPx: 2048,
    maxVideoDurationSec: 60,
    maxAudioDurationSec: DEFAULT_MAX_AUDIO_DURATION_SEC,
    maxVideoPixels: 200 * 1000 * 1000,
    storageFolder: {
        image: "uploads",
        video: "video_uploads",
        audio: "audio_uploads",
    },
});

export const GENERATED_OUTPUT_UPLOAD_POLICY = freezePolicy({
    ...DEFAULT_UPLOAD_POLICY,
    maxImageSize: 50 * MB,
    maxVideoSize: 150 * MB,
    maxAudioSize: DEFAULT_MAX_AUDIO_SIZE,
    maxVideoDurationSec: 600,
    maxAudioDurationSec: DEFAULT_MAX_AUDIO_DURATION_SEC,
    maxDimensionPx: 8192,
    preserveOriginal: true,
    storageFolder: {
        image: "uploads",
        video: "video_uploads",
        audio: "audio_outputs",
    },
});

export const AUDIO_UPLOAD_POLICY = freezePolicy({
    ...DEFAULT_UPLOAD_POLICY,
    allowedTypes: ["audio"],
    allowedMimeTypes: [...DEFAULT_AUDIO_MIMES],
    maxImageSize: 0,
    maxVideoSize: 0,
    maxAudioSize: DEFAULT_MAX_AUDIO_SIZE,
    maxImagePixels: 0,
    maxVideoDurationSec: 0,
    maxAudioDurationSec: DEFAULT_MAX_AUDIO_DURATION_SEC,
    maxVideoPixels: 0,
    storageFolder: "audio_uploads",
});

export const CLIP_VIDEO_UPLOAD_POLICY = freezePolicy({
    ...DEFAULT_UPLOAD_POLICY,
    maxVideoSize: 150 * MB,
    maxVideoDurationSec: 600,
    maxAudioDurationSec: DEFAULT_MAX_AUDIO_DURATION_SEC,
});

export const ELEMENT_REFERENCE_UPLOAD_POLICY = freezePolicy({
    ...DEFAULT_UPLOAD_POLICY,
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

export const ELEMENT_SHEET_UPLOAD_POLICY = freezePolicy({
    ...ELEMENT_REFERENCE_UPLOAD_POLICY,
    maxFilesPerRequest: 1,
    storageFolder: "element-sheets",
});

export const ELEMENT_SOURCES_UPLOAD_POLICY = freezePolicy({
    ...ELEMENT_REFERENCE_UPLOAD_POLICY,
    maxFilesPerRequest: 6,
    storageFolder: "element-sheets",
});

export const CHARACTER_SHEET_UPLOAD_POLICY = freezePolicy({
    ...ELEMENT_REFERENCE_UPLOAD_POLICY,
    maxFilesPerRequest: 1,
    storageFolder: "character-sheets",
});

export const CHARACTER_DETAIL_UPLOAD_POLICY = freezePolicy({
    ...ELEMENT_REFERENCE_UPLOAD_POLICY,
    maxFilesPerRequest: 5,
    storageFolder: "character-details",
});

export const UPLOAD_POLICIES = Object.freeze({
    DEFAULT_UPLOAD_POLICY,
    GENERATED_OUTPUT_UPLOAD_POLICY,
    AUDIO_UPLOAD_POLICY,
    CLIP_VIDEO_UPLOAD_POLICY,
    ELEMENT_REFERENCE_UPLOAD_POLICY,
    ELEMENT_SHEET_UPLOAD_POLICY,
    ELEMENT_SOURCES_UPLOAD_POLICY,
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
});

export function resolveMiddlewarePolicy(policy = DEFAULT_UPLOAD_POLICY) {
    const resolved =
        policy && typeof policy === "object" && Array.isArray(policy.allowedTypes)
            ? policy
            : DEFAULT_UPLOAD_POLICY;
    const imageLimit = resolved.maxImageSize ?? 0;
    const videoLimit = resolved.maxVideoSize ?? 0;
    const audioLimit = resolved.maxAudioSize ?? 0;
    const maxSizeBytes = Math.max(imageLimit, videoLimit, audioLimit);
    return {
        isPolicyObject: true,
        imageLimit,
        videoLimit,
        audioLimit,
        maxSizeBytes,
        allowedMimeTypes: resolved.allowedMimeTypes,
        streamAllowedMimeTypes: resolved.allowedMimeTypes,
        allowedTypes: resolved.allowedTypes,
    };
}

export default UPLOAD_POLICIES;
