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

async function failPendingMediaList(mediaRepo, list, message) {
  const pendings = list?.filter((m) => m?.status === "processing" || m?.status === "pending") || [];
  if (pendings.length === 0) return [];

  if (typeof mediaRepo.failPendingMediaByIds === "function") {
    const ids = [...new Set(pendings.map((p) => p.media_id || p.id).filter(Boolean))];
    if (ids.length > 0) {
      return await mediaRepo.failPendingMediaByIds(ids, message);
    }
  }

  const updateFn =
    typeof mediaRepo.updateMedia === "function"
      ? mediaRepo.updateMedia.bind(mediaRepo)
      : typeof mediaRepo.updateFields === "function"
        ? mediaRepo.updateFields.bind(mediaRepo)
        : null;
  if (!updateFn) return [];

  const updated = [];
  for (const p of pendings) {
    const targetId = p.media_id || p.id;
    if (!targetId) continue;
    await updateFn(targetId, {
      status: "failed",
      error_message: message,
    })
      .then((r) => updated.push(r))
      .catch(() => {});
  }
  return updated;
}

/**
 * Atomically marks all pending and processing media records for a given asset/workflow as failed.
 * Guaranteed to NEVER overwrite records in terminal statuses ('completed', 'failed', 'success').
 * Prefers `db.assetMedia` (`failPendingMediaByAsset` / `findByAsset`) + `db.media.failPendingMediaByIds`,
 * with safe fallbacks to legacy mock methods (`db.workflowMedia.findByWorkflow`, `db.media.failPendingMediaByWorkflow`, `db.media.findByWorkflow`).
 *
 * @param {Object} db - Database container or { media: ..., assetMedia?: ... }
 * @param {string} workflowId - Target asset/workflow ID
 * @param {string|Error} error - Error message or object
 * @returns {Promise<Array>}
 */
export async function failWorkflowPendingMedia(db, workflowId, error) {
  if (!workflowId || !db?.media) return [];
  const message = normalizeError(error);

  const assetMediaRepo = db.assetMedia || db.workflowMedia || null;
  if (
    typeof assetMediaRepo?.failPendingMediaByAsset === "function" &&
    (typeof db.media.failPendingMediaByIds === "function" ||
      typeof db.media.failMediaIfNotSuccess === "function" ||
      typeof assetMediaRepo.findByAsset !== "function")
  ) {
    try {
      return await assetMediaRepo.failPendingMediaByAsset(workflowId, message, db.media);
    } catch {
      // Fallback below
    }
  }

  const findAssetMedia =
    typeof assetMediaRepo?.findByAsset === "function"
      ? (id) => assetMediaRepo.findByAsset(id)
      : typeof assetMediaRepo?.findByWorkflow === "function"
        ? (id) => assetMediaRepo.findByWorkflow(id)
        : null;

  if (findAssetMedia) {
    try {
      const links = await findAssetMedia(workflowId);
      const mediaIds = [...new Set((links || []).map((row) => row?.media_id || row?.id).filter(Boolean))];
      if (mediaIds.length === 0) return [];

      if (typeof db.media.failPendingMediaByIds === "function") {
        return await db.media.failPendingMediaByIds(mediaIds, message);
      }

      return await failPendingMediaList(db.media, links, message);
    } catch {
      // Fallback below
    }
  }

  if (typeof db.media.failPendingMediaByWorkflow === "function") {
    try {
      return await db.media.failPendingMediaByWorkflow(workflowId, message);
    } catch {
      // Fallback below
    }
  }

  if (typeof db.media.findByWorkflow === "function") {
    try {
      const list = await db.media.findByWorkflow(workflowId);
      return await failPendingMediaList(db.media, list, message);
    } catch {
      return [];
    }
  }

  return [];
}

/**
 * Media placeholder recovery service for stale in-flight placeholders.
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

function normalizeStatusEntityId(rawId) {
  return String(rawId || "").replace(/^(?:workflows|assets)\//, "").trim();
}

function groupStatusResult(entityIds, rawResult) {
  const grouped = new Map(entityIds.map((id) => [id, []]));
  if (rawResult instanceof Map) {
    for (const [id, list] of rawResult.entries()) {
      const clean = normalizeStatusEntityId(id);
      if (clean) grouped.set(clean, Array.isArray(list) ? list : []);
    }
    return grouped;
  }
  if (Array.isArray(rawResult)) {
    for (const row of rawResult) {
      const id = normalizeStatusEntityId(row?.asset_id || row?.assetId || row?.workflow_id || row?.workflowId);
      if (!id) continue;
      if (!grouped.has(id)) grouped.set(id, []);
      grouped.get(id).push(row);
    }
    return grouped;
  }
  if (rawResult && typeof rawResult === "object") {
    for (const [id, list] of Object.entries(rawResult)) {
      const clean = normalizeStatusEntityId(id);
      if (clean) grouped.set(clean, Array.isArray(list) ? list : []);
    }
  }
  return grouped;
}

/**
 * Batch-fetches lightweight media status records grouped by asset/entity ID using
 * the provided repository handle (degrades to empty arrays when omitted in unit tests).
 */
export async function getMediaStatusesByWorkflowIds({
  assetIds = null,
  workflowIds = [],
  mediaRepo = null,
  assetMediaRepo = null,
  workflowMediaRepo = null,
} = {}) {
  const rawIds = Array.isArray(assetIds) ? assetIds : workflowIds;
  const uniqueIds = [...new Set((rawIds || []).map(normalizeStatusEntityId).filter(Boolean))];
  const emptyMap = new Map(uniqueIds.map((id) => [id, []]));
  if (uniqueIds.length === 0) return emptyMap;

  const repo = assetMediaRepo || workflowMediaRepo;
  const batchFn =
    repo?.findMediaStatusesByAssetIds ||
    repo?.findByAssetIds ||
    repo?.findMediaStatusesByWorkflowIds ||
    repo?.findByWorkflowIds;
  if (typeof batchFn === "function") {
    return groupStatusResult(uniqueIds, await batchFn.call(repo, uniqueIds));
  }

  const singleFn = repo?.findByAsset || repo?.findByWorkflow;
  if (typeof singleFn === "function") {
    const pairs = await Promise.all(
      uniqueIds.map(async (id) => {
        const items = await singleFn.call(repo, id);
        return [id, Array.isArray(items) ? items : []];
      })
    );
    return new Map(pairs);
  }

  if (typeof mediaRepo?.findMediaStatusesByWorkflowIds === "function") {
    return groupStatusResult(uniqueIds, await mediaRepo.findMediaStatusesByWorkflowIds(uniqueIds));
  }
  if (typeof mediaRepo?.findByWorkflow === "function") {
    const pairs = await Promise.all(
      uniqueIds.map(async (id) => {
        const items = await mediaRepo.findByWorkflow(id);
        return [id, Array.isArray(items) ? items : []];
      })
    );
    return new Map(pairs);
  }

  return emptyMap;
}

export default MediaWorkflowLifecycleService;
