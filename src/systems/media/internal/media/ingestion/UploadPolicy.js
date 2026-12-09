/**
 * UploadPolicy
 * Declarative, frozen per-request upload policy presets (ADR-0012).
 *
 * NOTE: maxFilesPerRequest is a per-request HTTP/upload limit only;
 * entity-level quotas are enforced independently by peer modules.
 */

const MB = 1024 * 1024;

export const DEFAULT_IMAGE_MIMES = Object.freeze([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "image/avif",
]);

export const DEFAULT_VIDEO_MIMES = Object.freeze([
    "video/mp4",
    "video/webm",
    "video/quicktime",
]);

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
    const copy = { ...policy };
    if (Array.isArray(copy.allowedTypes)) {
        copy.allowedTypes = Object.freeze([...copy.allowedTypes]);
    }
    if (Array.isArray(copy.allowedMimeTypes)) {
        copy.allowedMimeTypes = Object.freeze([...copy.allowedMimeTypes]);
    }
    if (copy.storageFolder && typeof copy.storageFolder === "object") {
        copy.storageFolder = Object.freeze({ ...copy.storageFolder });
    }
    return Object.freeze(copy);
}

export const DEFAULT_UPLOAD_POLICY = freezePolicy({
    allowedTypes: ["image", "video", "audio"],
    allowedMimeTypes: [
        ...DEFAULT_IMAGE_MIMES,
        ...DEFAULT_VIDEO_MIMES,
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

export function createUploadPolicy(overrides = {}, basePolicy = DEFAULT_UPLOAD_POLICY) {
    return freezePolicy({
        ...basePolicy,
        ...overrides,
    });
}

export const GENERATED_OUTPUT_UPLOAD_POLICY = createUploadPolicy({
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

export const AUDIO_UPLOAD_POLICY = createUploadPolicy({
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

export const CLIP_VIDEO_UPLOAD_POLICY = createUploadPolicy({
    maxVideoSize: 150 * MB,
    maxVideoDurationSec: 600,
    maxAudioDurationSec: DEFAULT_MAX_AUDIO_DURATION_SEC,
});

export const UPLOAD_POLICIES = Object.freeze({
    DEFAULT_UPLOAD_POLICY,
    GENERATED_OUTPUT_UPLOAD_POLICY,
    AUDIO_UPLOAD_POLICY,
    CLIP_VIDEO_UPLOAD_POLICY,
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
