/**
 * MediaWorkflowLifecycleService
 *
 * @owns Media generation placeholder lifecycle and stale-placeholder recovery transitions.
 */

import { createLogger } from "#shared";
import {
  MEDIA_WORKFLOW_STATUS,
  MEDIA_IN_FLIGHT_STATUSES,
  isMediaInFlight,
  isMediaFailed,
  hasInFlightMedia,
  areAllWorkflowMediaFailed,
} from "./mediaStatus.js";

const lifecycleLogger = createLogger("media_lifecycle");

const VALID_MEDIA_TYPES = new Set(["image", "video", "audio"]);

export {
  MEDIA_WORKFLOW_STATUS,
  MEDIA_IN_FLIGHT_STATUSES,
  isMediaInFlight,
  isMediaFailed,
  hasInFlightMedia,
  areAllWorkflowMediaFailed,
};

/**
 * Extracts optional persisted media metadata columns from camelCase or snake_case inputs.
 * Only includes non-undefined keys so minimal DB insert/update payloads stay unchanged.
 *
 * @param {Object} [source={}]
 * @returns {Object}
 */
export function extractOptionalMediaMetadata(source = {}) {
  if (!source || typeof source !== "object") return {};

  const out = {};

  const rawMediaType =
    source.media_type ??
    source.mediaType ??
    (VALID_MEDIA_TYPES.has(source.type) ? source.type : undefined);
  if (rawMediaType !== undefined) {
    out.media_type = rawMediaType;
  }

  if (source.duration_ms !== undefined) {
    out.duration_ms = source.duration_ms;
  } else if (source.durationMs !== undefined) {
    out.duration_ms = source.durationMs;
  } else {
    const rawSec = source.duration_sec ?? source.durationSec;
    if (typeof rawSec === "number" && Number.isFinite(rawSec) && rawSec >= 0) {
      out.duration_ms = Math.round(rawSec * 1000);
    }
  }

  if (source.fps !== undefined) {
    out.fps = source.fps;
  }

  if (source.has_audio !== undefined) {
    out.has_audio = source.has_audio;
  } else if (source.hasAudio !== undefined) {
    out.has_audio = source.hasAudio;
  }

  if (source.codec !== undefined) {
    out.codec = source.codec;
  }

  const rawMime = source.mime_type ?? source.mimeType ?? source.detectedMime ?? source.mime;
  if (rawMime !== undefined) {
    out.mime_type = rawMime;
  }

  const rawFileSize = source.file_size ?? source.fileSize ?? source.sizeBytes ?? source.size;
  if (rawFileSize !== undefined) {
    out.file_size = rawFileSize;
  }

  const rawThumbnail = source.thumbnail_url ?? source.thumbnailUrl;
  if (rawThumbnail !== undefined) {
    out.thumbnail_url = rawThumbnail;
  }

  return out;
}

function normalizeError(error, fallback = "Generation failed") {
  if (!error) return fallback;
  if (typeof error === "string") return error;
  return error.message || fallback;
}

/**
 * Atomically marks all pending and processing media records for a given workflow as failed.
 * Guaranteed to NEVER overwrite records in terminal statuses ('completed', 'failed', 'success').
 * Supports direct repository atomic query as well as fallback iteration.
 *
 * @param {Object} db - Database container or { media: ... }
 * @param {string} workflowId - Target workflow ID
 * @param {string|Error} error - Error message or object
 * @returns {Promise<Array>}
 */
export async function failWorkflowPendingMedia(db, workflowId, error) {
  if (!workflowId || !db?.media) return [];
  const message = normalizeError(error);

  if (typeof db.media.failPendingMediaByWorkflow === "function") {
    try {
      return await db.media.failPendingMediaByWorkflow(workflowId, message);
    } catch {
      // Fallback below
    }
  }

  try {
    const list = await db.media.findByWorkflow(workflowId);
    const pendings = list?.filter((m) => m.status === "processing" || m.status === "pending") || [];
    const updated = [];
    for (const p of pendings) {
      await db.media.updateMedia(p.id, {
        status: "failed",
        error_message: message,
      }).then((r) => updated.push(r)).catch(() => {});
    }
    return updated;
  } catch {
    return [];
  }
}

/**
 * Media placeholder recovery service for expired billing holds and stale in-flight placeholders.
 */
export class MediaWorkflowLifecycleService {
  constructor({ db = null } = {}) {
    this.db = db;
  }

  async _failMedia(mediaId, error) {
    if (!this.db?.media || !mediaId) return false;
    const message = normalizeError(error);
    try {
      if (typeof this.db.media.findById === "function") {
        const existing = await this.db.media.findById(mediaId).catch(() => null);
        if (existing?.status === MEDIA_WORKFLOW_STATUS.SUCCESS) {
          return false;
        }
      }

      if (typeof this.db.media.failMediaIfNotSuccess === "function") {
        const updated = await this.db.media.failMediaIfNotSuccess(mediaId, message);
        return Boolean(updated);
      }

      if (typeof this.db.media.updateFields === "function") {
        await this.db.media.updateFields(mediaId, {
          status: MEDIA_WORKFLOW_STATUS.FAILED,
          error_message: message,
        });
      } else if (typeof this.db.media.updateMedia === "function") {
        await this.db.media.updateMedia(mediaId, {
          status: MEDIA_WORKFLOW_STATUS.FAILED,
          error_message: message,
        });
      } else {
        return false;
      }
      return true;
    } catch (err) {
      lifecycleLogger.error(
        { event: "media_lifecycle.fail_placeholder_failed", mediaId, err: err?.message },
        "failMedia failed"
      );
      return false;
    }
  }

  /**
   * Completes a media placeholder row with its final URL, dimensions, and optional rich metadata.
   * For audio media (`media_type === "audio"`), preserves `width: null, height: null` without
   * fabricating fake 1024x1024 dimensions. Only non-undefined optional metadata fields are written.
   *
   * @param {Object} params
   * @param {string} params.mediaId
   * @param {string} params.url
   * @param {number|null} [params.width]
   * @param {number|null} [params.height]
   * @param {Object} [params.metadata={}]
   * @param {Object} [params.generationConfig]
   * @returns {Promise<Object|null>}
   */
  async completeMedia({
    mediaId,
    url,
    width = undefined,
    height = undefined,
    metadata = {},
    generationConfig = undefined,
    ...rest
  } = {}) {
    if (!this.db?.media || !mediaId || !url) return null;

    const optionalMeta = extractOptionalMediaMetadata({
      ...rest,
      ...(metadata && typeof metadata === "object" ? metadata : {}),
    });
    const isAudio =
      optionalMeta.media_type === "audio" ||
      (typeof optionalMeta.mime_type === "string" && optionalMeta.mime_type.toLowerCase().startsWith("audio/"));

    if (isAudio && optionalMeta.media_type === undefined) {
      optionalMeta.media_type = "audio";
    }

    const patch = {
      url,
      status: MEDIA_WORKFLOW_STATUS.SUCCESS,
      error_message: null,
      ...(isAudio
        ? {
            width: width != null && Number(width) > 0 ? Number(width) : null,
            height: height != null && Number(height) > 0 ? Number(height) : null,
          }
        : {
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
          }),
      ...optionalMeta,
      ...(generationConfig !== undefined ? { generation_config: generationConfig } : {}),
    };

    if (typeof this.db.media.updateMedia === "function") {
      return await this.db.media.updateMedia(mediaId, patch);
    }
    if (typeof this.db.media.updateFields === "function") {
      return await this.db.media.updateFields(mediaId, patch);
    }
    return null;
  }

  /**
   * Domain recovery: reconcile and mark media associated with an expired billing hold as failed.
   * Centralizes media status transition for worker crashes / unhandled execution drops.
   *
   * @param {Object} params
   * @param {string} params.holdId
   * @param {string} [params.workflowId]
   * @param {string} [params.mediaId]
   * @param {string} [params.reason]
   * @returns {Promise<boolean>}
   */
  async failForExpiredHold({
    holdId,
    assetId = null,
    workflowId = null,
    mediaId = null,
    reason = "Generation execution timed out. Your credits have been refunded.",
  } = {}) {
    if (!this.db?.media) return false;
    const resolvedAssetId = assetId || workflowId || null;

    try {
      if (mediaId) {
        return await this._failMedia(mediaId, reason);
      }

      if (resolvedAssetId && typeof this.db.media.findByWorkflow === "function") {
        const list = await this.db.media.findByWorkflow(resolvedAssetId).catch(() => []);
        const pending = list?.find((m) => m.status === "processing" || m.status === "pending");
        if (pending?.id) {
          return await this._failMedia(pending.id, reason);
        }
      }

      return false;
    } catch (err) {
      lifecycleLogger.error(
        { event: "media_lifecycle.fail_expired_hold_failed", holdId, assetId: resolvedAssetId, workflowId: resolvedAssetId, mediaId, err: err?.message },
        "failForExpiredHold failed"
      );
      return false;
    }
  }

  /**
   * Sweeps and marks any orphan or crashed media placeholders that have exceeded
   * their processing TTL (default: 30 minutes) as failed.
   *
   * @param {Object} [options]
   * @param {number} [options.maxAgeMinutes=30]
   * @param {string} [options.reason]
   * @returns {Promise<number>} Number of swept placeholders
   */
  async sweepStalePlaceholders({
    maxAgeMinutes = 30,
    reason = "Generation execution timed out. Placeholder expired.",
  } = {}) {
    if (!this.db?.media) return 0;

    try {
      const cutoffTime = new Date(Date.now() - maxAgeMinutes * 60 * 1000).toISOString();
      const staleItems = typeof this.db.media.findStalePlaceholders === "function"
        ? await this.db.media.findStalePlaceholders(cutoffTime)
        : [];

      let sweptCount = 0;
      for (const item of staleItems) {
        if (item?.id) {
          await this._failMedia(item.id, reason);
          sweptCount++;
        }
      }
      return sweptCount;
    } catch {
      return 0;
    }
  }
}

export default MediaWorkflowLifecycleService;
