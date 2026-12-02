const VIDEO_EXTENSION_REGEX = /\.(?:mp4|webm|mov|m4v)(?:$|[?#])/i;
const AUDIO_EXTENSION_REGEX = /\.(?:mp3|wav|m4a|ogg|flac|aac|opus|weba)(?:$|[?#])/i;

/**
 * Checks whether a MIME type string represents an audio format.
 *
 * @param {string|null|undefined} mimeType
 * @returns {boolean}
 */
export function isAudioMime(mimeType) {
  return String(mimeType || "").trim().toLowerCase().startsWith("audio/");
}

/**
 * Checks whether a URL or path string points to a known audio extension or audio data URI.
 *
 * @param {string|null|undefined} url
 * @returns {boolean}
 */
export function isAudioUrl(url) {
  if (typeof url !== "string" || !url.trim()) return false;
  const trimmed = url.trim();
  if (trimmed.toLowerCase().startsWith("data:")) {
    const dataMime = trimmed.slice(5).split(/[;,]/, 1)[0].trim().toLowerCase();
    return dataMime.startsWith("audio/");
  }
  try {
    return AUDIO_EXTENSION_REGEX.test(new URL(trimmed).pathname);
  } catch {
    return AUDIO_EXTENSION_REGEX.test(trimmed);
  }
}

/**
 * Normalizes a list of allowed media type strings into a lowercase Set (or null if unrestricted).
 *
 * @param {string[]|null|undefined} raw
 * @returns {Set<string>|null}
 */
export function normalizeAllowedMediaTypes(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const normalized = raw
    .map((t) => (typeof t === "string" ? t.trim().toLowerCase() : ""))
    .filter(Boolean);
  return normalized.length > 0 ? new Set(normalized) : null;
}

/**
 * Infers canonical media type ("image" | "video" | "audio") from explicit fields, MIME type,
 * step ID, or URL file extension. Defaults to "image" when undetermined.
 *
 * @param {Object} [info={}]
 * @returns {"image"|"video"|"audio"}
 */
export function inferMediaType({
  url = "",
  mimeType = null,
  mime_type = null,
  stepId = null,
  step_id = null,
  mediaType = null,
  media_type = null,
} = {}) {
  const explicitType = String(mediaType || media_type || "").trim().toLowerCase();
  if (explicitType === "video" || explicitType === "image" || explicitType === "audio") {
    return explicitType;
  }

  const mime = String(mimeType || mime_type || "").trim().toLowerCase();
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";

  const step = String(stepId || step_id || "").trim().toLowerCase();
  if (step === "video_generation" || step.startsWith("video_")) return "video";
  if (step === "audio_generation" || step.startsWith("audio_")) return "audio";

  if (typeof url === "string" && url.trim()) {
    const trimmed = url.trim();
    if (trimmed.toLowerCase().startsWith("data:")) {
      const dataMime = trimmed.slice(5).split(/[;,]/, 1)[0].trim().toLowerCase();
      if (dataMime.startsWith("video/")) return "video";
      if (dataMime.startsWith("audio/")) return "audio";
      if (dataMime.startsWith("image/")) return "image";
    }
    let target = trimmed;
    try {
      target = new URL(trimmed).pathname;
    } catch {
      // Fall back to raw path/filename string
    }
    if (VIDEO_EXTENSION_REGEX.test(target)) return "video";
    if (AUDIO_EXTENSION_REGEX.test(target)) return "audio";
  }

  return "image";
}

export default { normalizeAllowedMediaTypes, inferMediaType, isAudioMime, isAudioUrl };
