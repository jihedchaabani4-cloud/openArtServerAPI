/**
 * MediaService
 * Canonical owner of the Media application entity (`public.media`).
 *
 * @owns Canonical CRUD, pure upload, cursor listing, orphan deletion, status transitions, and metadata queries for public.media records.
 *
 * Clean Architecture Boundary:
 *   - Represents the canonical Media entity in the database (`public.media` table).
 *   - Encapsulates pure media upload, cursor listing, ownership checks, orphan deletion, and field mutations.
 *   - Strictly independent of `public.assets` / `public.asset_media` (owned by AssetService/AssetMediaService) and `#workspace/tools` (uses IoC `resolveProjectId`).
 */

import { randomUUID } from "node:crypto";
import {
    AppError,
    createLogger,
    calculateAspectRatio,
    parsePaginationParams,
} from "#shared";
import { assertWorkspaceOwns as assertOwns } from "../../ownership.js";
import {
    MediaConflictError,
    MediaError,
    MediaNotFoundError,
    MediaStorageError,
    MediaValidationError,
} from "../../errors.js";
import { DEFAULT_UPLOAD_POLICY } from "../ingestion/UploadPolicy.js";
import { SourceResolver } from "../ingestion/SourceResolver.js";
import {
    extractOptionalMediaMetadata,
    isMediaInFlight,
} from "./MediaLifecycleService.js";

const mediaLogger = createLogger("media_service");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_MEDIA_TYPES = new Set(["image", "video", "audio"]);
const ALLOWED_MEDIA_STATUSES = new Set(["processing", "success", "failed"]);

function isPlainObject(val) {
    return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function createParamValidationError(message, param) {
    const err = new MediaValidationError(message, { field: param, context: param ? { param } : {} });
    err.code = "invalid_parameter";
    err.errorCode = "invalid_parameter";
    if (param) err.param = param;
    return err;
}

/**
 * Maps a `public.media` row into the canonical `/v1` Media DTO (100% snake_case).
 * Zero `step_id`, zero `workflow_id`, zero `file_url`, zero camelCase mirrors.
 *
 * @param {Object|null} row
 * @returns {Object|null}
 */
export function toV1MediaDto(row) {
    if (!row || typeof row !== "object") return null;

    const meta = isPlainObject(row.metadata) ? row.metadata : {};
    const mimeType = typeof row.mime_type === "string" && row.mime_type.trim() ? row.mime_type.trim() : null;

    let mediaType = typeof row.media_type === "string" && row.media_type.trim()
        ? row.media_type.trim().toLowerCase()
        : null;
    if (!mediaType) {
        if (mimeType && mimeType.toLowerCase().startsWith("audio/")) mediaType = "audio";
        else if (mimeType && mimeType.toLowerCase().startsWith("video/")) mediaType = "video";
        else mediaType = "image";
    }
    const isAudio = mediaType === "audio";

    const rawWidth = row.width !== undefined ? row.width : (meta.width ?? null);
    const rawHeight = row.height !== undefined ? row.height : (meta.height ?? null);
    const width = rawWidth !== null && Number.isFinite(Number(rawWidth)) && Number(rawWidth) > 0
        ? Number(rawWidth)
        : null;
    const height = rawHeight !== null && Number.isFinite(Number(rawHeight)) && Number(rawHeight) > 0
        ? Number(rawHeight)
        : null;

    let aspectRatio = row.aspect_ratio ?? meta.aspect_ratio ?? row.ratio ?? meta.ratio ?? null;
    if (isAudio) {
        aspectRatio = null;
    } else if (!aspectRatio && width && height) {
        aspectRatio = calculateAspectRatio(width, height);
    }

    const rawFileSize = row.file_size !== undefined ? row.file_size : null;
    const fileSize = rawFileSize !== null && Number.isFinite(Number(rawFileSize))
        ? Number(rawFileSize)
        : null;

    const durationMs = row.duration_ms !== undefined ? row.duration_ms : (meta.duration_ms ?? null);
    const fps = row.fps !== undefined ? row.fps : (meta.fps ?? null);
    const hasAudio = row.has_audio !== undefined ? row.has_audio : (meta.has_audio ?? null);
    const codec = row.codec !== undefined ? row.codec : (meta.codec ?? null);
    const thumbnailUrl = row.thumbnail_url !== undefined ? row.thumbnail_url : (meta.thumbnail_url ?? null);

    return {
        id: row.id ?? null,
        project_id: row.project_id ?? null,
        url: row.url ?? null,
        status: row.status || (row.url ? "success" : "processing"),
        media_type: mediaType,
        mime_type: mimeType,
        file_size: fileSize,
        width: isAudio ? null : width,
        height: isAudio ? null : height,
        aspect_ratio: aspectRatio ?? null,
        error_message: row.error_message ?? null,
        metadata: {
            duration_ms: durationMs ?? null,
            fps: fps ?? null,
            has_audio: hasAudio ?? null,
            codec: codec ?? null,
            thumbnail_url: thumbnailUrl ?? null,
        },
        created_at: row.create_time || row.created_at || null,
    };
}

export class MediaService {
    /**
     * @param {Object} deps
     * @param {Object} [deps.mediaRepo]          - MediaRepository instance
     * @param {Object} [deps.db]                 - Repository map containing db.media (and optional db.projects)
     * @param {Function} [deps.assertOwnsFn]     - Optional ownership assertion override (e.g. #identity/tools assertOwns)
     * @param {Object} [deps.mediaUploadService] - Optional MediaUploadService instance for pure uploads
     * @param {Object} [deps.storageService]     - Optional StorageService instance for orphan storage cleanup
     * @param {Function} [deps.resolveProjectId] - Optional IoC project resolver ({ userId, projectId }) => Promise<string>
     */
    constructor({
        mediaRepo = null,
        db = null,
        assertOwnsFn = null,
        mediaUploadService = null,
        storageService = null,
        resolveProjectId = null,
    } = {}) {
        const resolvedRepo = mediaRepo || db?.media;
        if (!resolvedRepo || typeof resolvedRepo.createMedia !== "function") {
            throw new MediaValidationError("MediaService requires mediaRepo (or db.media) implementing createMedia.");
        }
        this.mediaRepo = resolvedRepo;
        this.db = db || null;
        this.assertOwnsFn = typeof assertOwnsFn === "function" ? assertOwnsFn : null;
        this.mediaUploadService = mediaUploadService || null;
        this.storageService = storageService || null;
        this.resolveProjectId = typeof resolveProjectId === "function" ? resolveProjectId : null;
    }

    /**
     * Late-binds the IoC project resolver callback (configured by container.js without importing #workspace/tools).
     *
     * @param {Function|null} fn
     */
    setResolveProjectId(fn) {
        this.resolveProjectId = typeof fn === "function" ? fn : null;
    }

    async _assertProjectOwned(projectId, userId) {
        if (this.assertOwnsFn) {
            await this.assertOwnsFn("project", projectId, userId);
            return;
        }
        if (typeof this.db?.projects?.findByUser === "function") {
            const matches = await this.db.projects.findByUser(userId, projectId);
            if (Array.isArray(matches) && matches.length > 0) return;
            throw new MediaNotFoundError("Project not found", { resourceId: projectId });
        }
        if (typeof this.db?.projects?.findById === "function") {
            const proj = await this.db.projects.findById(projectId);
            if (proj && proj.user_id === userId) return;
            throw new MediaNotFoundError("Project not found", { resourceId: projectId });
        }
        await assertOwns("project", projectId, userId);
    }

    async _resolveTargetProjectId({ userId, projectId = null, allowOmitted = false } = {}) {
        const rawProjectId = typeof projectId === "string" ? projectId.trim() : (projectId ?? "");

        if (!rawProjectId) {
            if (allowOmitted) return null;
            if (this.resolveProjectId) {
                return await this.resolveProjectId({ userId, projectId: null });
            }
            if (typeof this.db?.projects?.ensureDefaultProject === "function") {
                const def = await this.db.projects.ensureDefaultProject(userId);
                if (def?.id) return def.id;
            }
            if (typeof this.db?.projects?.findMostRecentForUser === "function") {
                const latest = await this.db.projects.findMostRecentForUser(userId);
                if (latest?.id) return latest.id;
            }
            throw createParamValidationError("project_id is required.", "project_id");
        }

        if (rawProjectId === "default") {
            if (this.resolveProjectId) {
                return await this.resolveProjectId({ userId, projectId: "default" });
            }
            if (typeof this.db?.projects?.ensureDefaultProject === "function") {
                const def = await this.db.projects.ensureDefaultProject(userId);
                if (def?.id) return def.id;
            }
            throw createParamValidationError("Default project resolver is not configured.", "project_id");
        }

        if (!UUID_REGEX.test(rawProjectId)) {
            throw createParamValidationError("project_id must be a valid UUID or 'default'.", "project_id");
        }

        if (this.resolveProjectId) {
            return await this.resolveProjectId({ userId, projectId: rawProjectId });
        }

        await this._assertProjectOwned(rawProjectId, userId);
        return rawProjectId;
    }

    async _assertMediaOwnedRecord(mediaId, userId) {
        const normalizedId = typeof mediaId === "string" ? mediaId.trim() : "";
        if (!normalizedId) {
            throw new MediaNotFoundError("Media not found");
        }
        if (!userId) {
            throw new AppError("Authentication required", 401);
        }

        if (this.assertOwnsFn) {
            await this.assertOwnsFn("media", normalizedId, userId);
            const record = await this.mediaRepo.findById(normalizedId);
            if (!record) {
                throw new MediaNotFoundError("Media not found", { resourceId: normalizedId });
            }
            return record;
        }

        let owned = false;

        if (typeof this.mediaRepo.findMediaOwnershipRecord === "function") {
            const ownership = await this.mediaRepo.findMediaOwnershipRecord(normalizedId);
            const project = Array.isArray(ownership?.project) ? ownership.project[0] : ownership?.project;
            if (project?.user_id && project.user_id === userId) {
                owned = true;
            }
        }

        const record = await this.mediaRepo.findById(normalizedId);
        if (!record) {
            throw new MediaNotFoundError("Media not found", { resourceId: normalizedId });
        }

        if (!owned && record.user_id && record.user_id === userId) {
            owned = true;
        }
        if (!owned && record.project_id && typeof this.db?.projects?.findByUser === "function") {
            const matches = await this.db.projects.findByUser(userId, record.project_id);
            if (Array.isArray(matches) && matches.length > 0) {
                owned = true;
            }
        }

        if (!owned) {
            throw new MediaNotFoundError("Media not found", { resourceId: normalizedId });
        }

        return record;
    }

    /**
     * Create a canonical media record in `public.media`.
     * Does NOT write to `public.asset_media` (asset linking belongs to AssetMediaService).
     *
     * @param {Object} params
     * @param {string} [params.projectId]
     * @param {string} [params.userId]
     * @param {string} [params.stepId="upload"]
     * @param {string} params.url
     * @param {number} [params.width=1024]
     * @param {number} [params.height=1024]
     * @param {string} [params.status="success"]
     * @param {string} [params.errorMessage=null]
     * @returns {Promise<Object>} Created media record
     */
    async createMedia({
        projectId = null,
        userId = undefined,
        user_id = undefined,
        stepId = "upload",
        url,
        width = 1024,
        height = 1024,
        status = "success",
        errorMessage = null,
        generationConfigId: _ignoredGenConfigId = undefined,
        ...extra
    } = {}) {
        const traceId = randomUUID();
        const start = Date.now();
        const resolvedUserId = user_id !== undefined ? user_id : userId;

        const {
            workflowId: _ignoredWorkflowIdProp,
            workflow_id: _ignoredWfId,
            role: _ignoredRole,
            workflowType: _ignoredWfTypeProp,
            workflow_type: _ignoredWfType,
            is_primary: _ignoredIsPrimaryCol,
            isPrimary: _ignoredIsPrimaryProp,
            is_cover: _ignoredIsCoverCol,
            isCover: _ignoredIsCoverProp,
            generation_config_id: _ignoredGenConfigIdCol,
            ...restExtra
        } = extra;

        try {
            const mediaRecord = await this.mediaRepo.createMedia({
                project_id: projectId,
                ...(resolvedUserId !== undefined ? { user_id: resolvedUserId } : {}),
                step_id: stepId,
                url,
                width: Number(width) || 1024,
                height: Number(height) || 1024,
                status,
                error_message: errorMessage,
                ...restExtra,
            });

            mediaLogger.info(
                {
                    event: "media.created",
                    traceId,
                    mediaId: mediaRecord?.id,
                    projectId,
                    stepId,
                    durationMs: Date.now() - start,
                },
                "Created media record"
            );

            return mediaRecord;
        } catch (err) {
            mediaLogger.error(
                {
                    event: "media.create_failed",
                    traceId,
                    projectId,
                    stepId,
                    durationMs: Date.now() - start,
                    err: err?.message,
                },
                "Failed to create media record"
            );
            throw err;
        }
    }

    /**
     * Pure `/v1/media` upload: validates and uploads binary/URL/base64 via `MediaUploadService`
     * (`DEFAULT_UPLOAD_POLICY`) and inserts ONLY into `public.media` (ZERO Asset container creation).
     * Compensates by discarding the storage object if the DB insert fails.
     *
     * @param {Object} params
     * @param {any} params.source
     * @param {string} params.userId
     * @param {string|null} [params.projectId=null]
     * @returns {Promise<Object>} Canonical v1 Media DTO
     */
    async uploadMedia({ source, userId, projectId = null } = {}) {
        const traceId = randomUUID();
        const start = Date.now();

        if (!userId) {
            throw new AppError("Authentication required", 401);
        }
        if (!source) {
            throw createParamValidationError("A file upload, source_url, or base64 payload is required.", "file");
        }

        let descriptor;
        try {
            descriptor = SourceResolver.resolve(source);
        } catch (resolveErr) {
            throw createParamValidationError(resolveErr.message, "source");
        }
        if (descriptor.kind === "media_id") {
            throw createParamValidationError(
                "Cannot upload an existing media_id as a new media file.",
                "source"
            );
        }

        if (!this.mediaUploadService || typeof this.mediaUploadService.upload !== "function") {
            throw new MediaError("MEDIA_CONFIG_ERROR", "MediaUploadService is not configured on MediaService.", {
                statusCode: 500,
            });
        }

        const targetProjectId = await this._resolveTargetProjectId({
            userId,
            projectId,
            allowOmitted: false,
        });

        const uploadResult = await this.mediaUploadService.upload({
            files: [source],
            policy: DEFAULT_UPLOAD_POLICY,
            maxFiles: 1,
            userId,
        });
        const uploadedList = Array.isArray(uploadResult) ? uploadResult : uploadResult?.uploaded;
        const uploaded = Array.isArray(uploadedList) ? uploadedList[0] : null;
        if (!uploaded || !uploaded.url) {
            throw new MediaStorageError("Failed to upload media to cloud storage.");
        }

        const optionalMeta = extractOptionalMediaMetadata(uploaded);
        const mediaType =
            optionalMeta.media_type ||
            (typeof uploaded.mimeType === "string" && uploaded.mimeType.toLowerCase().startsWith("audio/")
                ? "audio"
                : typeof uploaded.mimeType === "string" && uploaded.mimeType.toLowerCase().startsWith("video/")
                    ? "video"
                    : "image");
        const isAudio = mediaType === "audio";

        const width = isAudio ? null : (uploaded.width ?? null);
        const height = isAudio ? null : (uploaded.height ?? null);
        const aspectRatio = isAudio
            ? null
            : (uploaded.ratio || (width && height ? calculateAspectRatio(width, height) : null));

        const metadata = {};
        if (!isAudio) {
            if (width) metadata.width = width;
            if (height) metadata.height = height;
            if (aspectRatio) metadata.aspect_ratio = aspectRatio;
        }
        for (const key of ["duration_ms", "fps", "has_audio", "codec", "thumbnail_url"]) {
            if (optionalMeta[key] !== undefined) {
                metadata[key] = optionalMeta[key];
            }
        }
        if (uploaded.sampleRate !== undefined) metadata.sample_rate = uploaded.sampleRate;
        if (uploaded.channels !== undefined) metadata.channels = uploaded.channels;

        try {
            const row = await this.mediaRepo.createMedia({
                user_id: userId,
                project_id: targetProjectId,
                step_id: "UPLOAD",
                status: "success",
                url: uploaded.url,
                media_type: mediaType,
                mime_type: optionalMeta.mime_type ?? uploaded.mimeType ?? null,
                file_size: optionalMeta.file_size ?? uploaded.size ?? uploaded.sizeBytes ?? null,
                width,
                height,
                metadata,
            });

            mediaLogger.info(
                {
                    event: "media.uploaded",
                    traceId,
                    mediaId: row?.id,
                    userId,
                    projectId: targetProjectId,
                    mediaType,
                    durationMs: Date.now() - start,
                },
                "Uploaded standalone media record"
            );

            return toV1MediaDto(row);
        } catch (dbErr) {
            if (uploaded.storageKey && typeof this.mediaUploadService?.discard === "function") {
                await this.mediaUploadService.discard([uploaded.storageKey]).catch((discardErr) => {
                    mediaLogger.error(
                        {
                            event: "media.upload.discard_failed",
                            traceId,
                            storageKey: uploaded.storageKey,
                            err: discardErr?.message,
                        },
                        "Failed to discard uploaded storage object after DB error"
                    );
                });
            }
            throw dbErr;
        }
    }

    /**
     * Lists owned media records with keyset cursor pagination and optional filters.
     * Supports `projectId === "default"` (resolved via IoC `resolveProjectId`), explicit project UUID
     * (verified owned or 404), or omitted (user-wide).
     *
     * @param {Object} params
     * @param {string} params.userId
     * @param {string|null} [params.projectId=null]
     * @param {string|null} [params.mediaType=null]
     * @param {string|null} [params.status=null]
     * @param {number|string} [params.limit=20]
     * @param {string|null} [params.cursor=null]
     * @returns {Promise<{ data: Object[], meta: { limit: number, has_more: boolean, next_cursor: string|null } }>}
     */
    async listOwnedMedia({
        userId,
        projectId = null,
        mediaType = null,
        status = null,
        limit = 20,
        cursor = null,
    } = {}) {
        if (!userId) {
            throw new AppError("Authentication required", 401);
        }

        const { limit: parsedLimit, decodedCursor } = parsePaginationParams(
            { limit, cursor },
            { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
        );

        let normalizedMediaType = null;
        if (mediaType !== null && mediaType !== undefined && String(mediaType).trim() !== "") {
            normalizedMediaType = String(mediaType).trim().toLowerCase();
            if (!ALLOWED_MEDIA_TYPES.has(normalizedMediaType)) {
                throw createParamValidationError(
                    "media_type must be one of: image, video, audio.",
                    "media_type"
                );
            }
        }

        let normalizedStatus = null;
        if (status !== null && status !== undefined && String(status).trim() !== "") {
            normalizedStatus = String(status).trim().toLowerCase();
            if (!ALLOWED_MEDIA_STATUSES.has(normalizedStatus)) {
                throw createParamValidationError(
                    "status must be one of: processing, success, failed.",
                    "status"
                );
            }
        }

        const resolvedProjectId = await this._resolveTargetProjectId({
            userId,
            projectId,
            allowOmitted: true,
        });

        const { items, hasMore, nextCursor } = await this.mediaRepo.listPaginated({
            userId,
            projectId: resolvedProjectId,
            mediaType: normalizedMediaType,
            status: normalizedStatus,
            limit: parsedLimit,
            decodedCursor,
        });

        return {
            data: (items || []).map(toV1MediaDto),
            meta: {
                limit: parsedLimit,
                has_more: hasMore === true,
                next_cursor: nextCursor ?? null,
            },
        };
    }

    /**
     * Retrieve a canonical v1 media DTO by its UUID after verifying fail-closed ownership.
     *
     * @param {Object} params
     * @param {string} params.mediaId
     * @param {string} params.userId
     * @returns {Promise<Object>} Canonical v1 Media DTO
     */
    async getOwnedMedia({ mediaId, userId } = {}) {
        const record = await this._assertMediaOwnedRecord(mediaId, userId);
        return toV1MediaDto(record);
    }

    /**
     * Deletes an orphan `public.media` row owned by `userId`.
     * - Enforces ownership (404 if missing or foreign).
     * - Rejects in-flight media (409 `media_processing`).
     * - Atomically checks 3-table junction references via `reapIfOrphan(mediaId)`:
     *   - Still referenced -> throws 409 `media_in_use` with `details: { remaining_links }`.
     *   - True orphan -> best-effort deletes object from `storageService` and returns `{ id, deleted: true }`.
     *
     * @param {Object} params
     * @param {string} params.mediaId
     * @param {string} params.userId
     * @returns {Promise<{ id: string, deleted: true }>}
     */
    async deleteOrphanMedia({ mediaId, userId } = {}) {
        const normalizedId = typeof mediaId === "string" ? mediaId.trim() : "";
        const record = await this._assertMediaOwnedRecord(normalizedId, userId);

        if (isMediaInFlight(record)) {
            throw new MediaConflictError("Cannot delete media while it is still processing.", {
                code: "media_processing",
                statusCode: 409,
                context: { mediaId: normalizedId, status: record.status },
            });
        }

        const result = await this.mediaRepo.reapIfOrphan(normalizedId);
        const isOrphan =
            result?.isOrphan === true ||
            (result?.isOrphan === undefined && result?.deleted === true);

        if (isOrphan !== true) {
            const remainingLinks = Number(result?.remainingLinks ?? result?.remaining_links ?? 0);
            const conflictErr = new MediaConflictError(
                "Cannot delete media because it is still referenced by one or more assets, characters, or elements.",
                {
                    code: "media_in_use",
                    statusCode: 409,
                    context: {
                        mediaId: normalizedId,
                        remaining_links: remainingLinks,
                    },
                }
            );
            conflictErr.details = { remaining_links: remainingLinks };
            throw conflictErr;
        }

        const storageUrl = result?.storageUrl || record.url || null;
        if (storageUrl && this.storageService) {
            try {
                const storagePath =
                    typeof this.storageService.extractStoragePath === "function"
                        ? this.storageService.extractStoragePath(storageUrl)
                        : typeof this.storageService.extractKey === "function"
                            ? this.storageService.extractKey(storageUrl)
                            : null;

                if (storagePath && typeof this.storageService.delete === "function") {
                    await this.storageService.delete(storagePath);
                } else if (typeof this.storageService.deleteByUrl === "function") {
                    await this.storageService.deleteByUrl(storageUrl);
                }
            } catch (storageErr) {
                mediaLogger.warn(
                    {
                        event: "media.delete_orphan.storage_cleanup_failed",
                        mediaId: normalizedId,
                        err: storageErr?.message,
                    },
                    "Best-effort storage cleanup failed after orphan media deletion"
                );
            }
        }

        return {
            id: normalizedId,
            deleted: true,
        };
    }

    /**
     * Retrieve a canonical media record by its UUID.
     *
     * @param {string} mediaId
     * @param {string} [columns="*"]
     * @returns {Promise<Object|null>}
     */
    async findById(mediaId, columns = "*") {
        if (!mediaId) return null;
        return this.mediaRepo.findById(mediaId, columns);
    }

    /**
     * Retrieve multiple media records by an array of UUIDs.
     *
     * @param {string[]} mediaIds
     * @returns {Promise<Object[]>}
     */
    async findByIds(mediaIds) {
        if (!Array.isArray(mediaIds) || mediaIds.length === 0) return [];
        return this.mediaRepo.findByIds(mediaIds);
    }

    /**
     * Retrieve a canonical media record by its public URL.
     *
     * @param {string} url
     * @returns {Promise<Object|null>}
     */
    async findByUrl(url) {
        if (!url) return null;
        return this.mediaRepo.findByUrl(url);
    }

    /**
     * Retrieve paginated media records belonging to a project.
     *
     * @param {string} projectId
     * @param {Object} [options]
     * @param {number} [options.limit=30]
     * @param {number} [options.offset=0]
     * @returns {Promise<Object[]>}
     */
    async findByProject(projectId, { limit = 30, offset = 0 } = {}) {
        if (!projectId) return [];
        return this.mediaRepo.findByProject(projectId, limit, offset);
    }

    /**
     * Retrieve the media record joined with its project owner (`id, project(user_id)`).
     *
     * @param {string} mediaId
     * @returns {Promise<{ id: string, project: { user_id: string|null }|null }|null>}
     */
    async findOwnershipRecord(mediaId) {
        if (!mediaId) return null;
        return this.mediaRepo.findMediaOwnershipRecord(mediaId);
    }

    /**
     * List lightweight media rows (`id, url, project_id`) for diagnostics and orphan scans.
     *
     * @param {Object} [options]
     * @param {string|null} [options.projectId=null]
     * @param {number} [options.limit=500]
     * @returns {Promise<Object[]>}
     */
    async listAll({ projectId = null, limit = 500 } = {}) {
        return this.mediaRepo.listAll({ projectId, limit });
    }

    /**
     * Update the processing status of a media record.
     *
     * @param {string} mediaId
     * @param {"pending"|"processing"|"success"|"failed"} status
     * @param {string} [errorMessage=null]
     * @returns {Promise<Object>}
     */
    async updateStatus(mediaId, status, errorMessage = null) {
        return this.mediaRepo.updateFields(mediaId, {
            status,
            error_message: errorMessage,
        });
    }

    /**
     * Update fields of a canonical media record.
     *
     * @param {string} mediaId
     * @param {Object} fields
     * @returns {Promise<Object>}
     */
    async updateFields(mediaId, fields = {}) {
        return this.mediaRepo.updateFields(mediaId, fields);
    }

    /**
     * Delete a media record row from `public.media`.
     *
     * @param {string} mediaId
     * @returns {Promise<boolean|void>}
     */
    async deleteById(mediaId) {
        return this.mediaRepo.deleteById(mediaId);
    }
}

export default MediaService;
