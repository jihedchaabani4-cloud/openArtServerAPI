/**
 * GenerationService
 * @owns System 1: Generation & Workflows — generation read/mutation business logic and project asset listings.
 *
 * Owns:
 * - Generation reads and mutations (generationsQuery / generationsMutation)
 * - Project asset listings with folder filtering, recursive traversal, and cursor pagination
 * - Project ownership and folder usability validation for asset listings
 *
 * Public methods:
 * - listGenerations(...)
 * - getLibrary(...)
 * - mutateGeneration(...)
 * - listProjectAssets({ userId, projectId, folderId, includeDescendants, limit, cursor })
 */

import { randomUUID } from "node:crypto";
import { calculateAspectRatio, AppError, createLogger, envConfig } from "#shared";
import {
    toAssetDto,
    getAssetById,
    getAssetPrimaryMedia,
    listProjectAssets as listProjectAssetsTool,
} from "#media/tools";
import { GenerationNotFoundError } from "../errors.js";

function indexFolderChildren(folders = []) {
    const map = new Map();
    for (const folder of folders) {
        if (!folder) continue;
        const parentKey = folder.parentId ?? folder.parent_id ?? null;
        const list = map.get(parentKey);
        if (list) {
            list.push(folder);
        } else {
            map.set(parentKey, [folder]);
        }
    }
    return map;
}

function collectFolderDescendantIds(children, folderId) {
    const result = new Set();
    const walk = (id) => {
        if (!id || result.has(id)) return;
        result.add(id);
        const directChildren = children.get(id);
        if (directChildren) {
            for (const child of directChildren) {
                walk(child.id);
            }
        }
    };
    if (folderId) walk(folderId);
    return result;
}

function isModelHidden(_name) {
    return false;
}

// ── Structured log helper (FR-011) ───────────────────────────────────────────
const genLogger = createLogger("domain:generation");

function log(operation, status, meta = {}) {
    genLogger.debug({
        operation: `GenerationService.${operation}`,
        status,
        ...meta,
    });
}

export class GenerationService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db.projects
     * @param {Object} deps.db.assets
     * @param {Object} deps.db.assetMedia
     * @param {Object} deps.db.media
     */
    constructor({ db }) {
        this.db = db;
    }

    // ── Private helpers ───────────────────────────────────────────────────────

    #assetRepo() {
        return this.db.assets || this.db.workflows;
    }

    #assetMediaRepo() {
        return this.db.assetMedia || this.db.workflowMedia;
    }

    /**
     * Returns all project IDs owned by userId.
     * Optionally filters to a single projectId (ownership check).
     */
    async #getOwnedProjectIds(userId, projectId = null) {
        const projects = await this.db.projects.findByUser(userId, projectId);
        return (projects || []).map((p) => p.id).filter(Boolean);
    }

    /**
     * Given a list of workflows, fetches candidate media from workflow_media (capped at 8,
     * ordered stably by created_at ASC, always preserving pinned primary_media_id)
     * alongside the legacy primary_media compatibility shim and generation configs.
     */
    async #buildLibraryPayload(workflows = [], { includeVersions = false } = {}) {
        const workflowIds = [...new Set(workflows.map((w) => w.id).filter(Boolean))];

        let relationMediaRows = [];
        if (workflowIds.length > 0) {
            const assetMediaRepo = this.#assetMediaRepo();
            if (typeof assetMediaRepo?.findByAssetIds === "function") {
                relationMediaRows = (await assetMediaRepo.findByAssetIds(workflowIds)) || [];
            } else if (typeof assetMediaRepo?.findByAsset === "function") {
                const perAsset = await Promise.all(
                    workflowIds.map((assetId) => assetMediaRepo.findByAsset(assetId))
                );
                relationMediaRows = perAsset.flat().filter(Boolean);
            } else if (typeof assetMediaRepo?.findByWorkflowIds === "function") {
                relationMediaRows = (await assetMediaRepo.findByWorkflowIds(workflowIds)) || [];
            } else if (typeof assetMediaRepo?.findByWorkflow === "function") {
                const perWf = await Promise.all(
                    workflowIds.map((wfId) => assetMediaRepo.findByWorkflow(wfId))
                );
                relationMediaRows = perWf.flat().filter(Boolean);
            }
        }

        let primaryMediaMap = new Map();
        const primaryMediaByWorkflowId = new Map();
        const getContainerId = (row) => row?.assetId || row?.asset_id || row?.workflowId || row?.workflow_id || null;
        for (const row of relationMediaRows) {
            if (row?.id && !primaryMediaMap.has(row.id)) {
                primaryMediaMap.set(row.id, row);
            }
            const wfId = getContainerId(row);
            if (wfId && (row?.is_primary || row?.isPrimary) && !primaryMediaByWorkflowId.has(wfId)) {
                primaryMediaByWorkflowId.set(wfId, row);
            }
        }

        const rawCandidatesByWorkflow = new Map();
        for (const wf of workflows) {
            rawCandidatesByWorkflow.set(wf.id, []);
        }
        for (const row of relationMediaRows) {
            const wfId = getContainerId(row);
            if (wfId && rawCandidatesByWorkflow.has(wfId)) {
                rawCandidatesByWorkflow.get(wfId).push(row);
            }
        }

        const selectWorkflowCandidates = (items = [], pinnedId = null, maxItems = 8) => {
            const indexed = items.map((item, idx) => ({
                item,
                idx,
                ts: String(item.workflow_media_created_at || item.created_at || item.create_time || ""),
            }));
            indexed.sort((a, b) => {
                if (a.ts < b.ts) return -1;
                if (a.ts > b.ts) return 1;
                return a.idx - b.idx;
            });

            const deduped = [];
            const seenIds = new Set();
            for (const { item } of indexed) {
                if (!item?.id) continue;
                if (seenIds.has(item.id)) continue;
                seenIds.add(item.id);
                deduped.push(item);
            }

            if (deduped.length <= maxItems) return deduped;

            const isMandatory = (m) => Boolean(pinnedId && m.id === pinnedId);

            const selectedIds = new Set();
            for (const m of deduped) {
                if (isMandatory(m) && selectedIds.size < maxItems) {
                    selectedIds.add(m.id);
                }
            }
            for (const m of deduped) {
                if (selectedIds.size >= maxItems) break;
                if (!selectedIds.has(m.id)) {
                    selectedIds.add(m.id);
                }
            }

            return deduped.filter((m) => selectedIds.has(m.id));
        };

        const cappedCandidatesByWorkflow = new Map();
        const allSelectedMedia = [];

        for (const wf of workflows) {
            const rawList = rawCandidatesByWorkflow.get(wf.id) || [];
            const pinnedMedia = primaryMediaByWorkflowId.get(wf.id) || null;
            const pinnedId = pinnedMedia?.mediaId || pinnedMedia?.media_id || pinnedMedia?.id || null;
            const mergedList =
                pinnedMedia && !rawList.some((m) => m.id === pinnedMedia.id)
                    ? [pinnedMedia, ...rawList]
                    : rawList;
            const capped = selectWorkflowCandidates(mergedList, pinnedId, 8);
            cappedCandidatesByWorkflow.set(wf.id, capped);
            if (pinnedMedia) allSelectedMedia.push(pinnedMedia);
            allSelectedMedia.push(...capped);
        }

        const formatGenerationInfo = (cfg, id) => {
            if (!cfg) return null;
            return {
                id: id || cfg.id || null,
                prompt: cfg.prompt || "",
                prompt_optimized: cfg.prompt_optimized || null,
                model: isModelHidden(cfg.model) ? null : (cfg.model || ""),
                aspect_ratio: cfg.aspect_ratio || null,
                generation_type: cfg.generation_type || (cfg.parameters?.input_image ? "IMAGE_TO_IMAGE" : "TEXT_ONLY"),
                seed: cfg.seed ?? cfg.parameters?.seed ?? null,
                visibility: cfg.visibility || "PRIVATE",
                parameters: cfg.parameters || {},
                provider: cfg.provider || null,
                references: Array.isArray(cfg.references) ? cfg.references : [],
            };
        };

        const formatMediaEntry = (mediaItem, wfId, fallbackAspectRatio) => {
            const mediaMeta =
                (mediaItem.mediaMetadata && typeof mediaItem.mediaMetadata === "object" ? mediaItem.mediaMetadata : null) ||
                (mediaItem.metadata && typeof mediaItem.metadata === "object" ? mediaItem.metadata : {});
            const resolvedWidth = mediaItem.width !== undefined ? mediaItem.width : (mediaMeta.width ?? null);
            const resolvedHeight = mediaItem.height !== undefined ? mediaItem.height : (mediaMeta.height ?? null);
            const ratio = (resolvedWidth && resolvedHeight)
                ? calculateAspectRatio(resolvedWidth, resolvedHeight)
                : (mediaItem.media_type === "audio" ? null : (fallbackAspectRatio || "1:1"));
            const versionNumber = mediaItem.version_number ?? mediaItem.versionNumber ?? null;
            const parentMediaId = mediaItem.parent_media_id ?? mediaItem.parentMediaId ?? null;
            const isPrimary = Boolean(mediaItem.is_primary || mediaItem.isPrimary);
            return {
                id: mediaItem.id,
                workflow_id: wfId,
                workflowId: wfId,
                ...(includeVersions ? {
                    asset_id: wfId,
                    assetId: wfId,
                    version_number: versionNumber,
                    versionNumber,
                    parent_media_id: parentMediaId,
                    parentMediaId,
                    is_primary: isPrimary,
                    isPrimary,
                } : {
                    ...(versionNumber !== null ? { version_number: versionNumber, versionNumber } : {}),
                    ...(parentMediaId !== null ? { parent_media_id: parentMediaId, parentMediaId } : {}),
                }),
                role: mediaItem.role || mediaItem.mediaRole || null,
                mediaRole: mediaItem.mediaRole || mediaItem.role || null,
                generation_config: mediaItem.generation_config ?? null,
                generationConfig: mediaItem.generation_config ?? null,
                step_id: mediaItem.step_id ?? null,
                url: mediaItem.url ?? null,
                media_type: mediaItem.media_type ?? null,
                mediaType: mediaItem.media_type ?? null,
                ...(mediaItem.mime_type ? { mime_type: mediaItem.mime_type, mimeType: mediaItem.mime_type } : {}),
                ...(mediaItem.file_size !== undefined && mediaItem.file_size !== null ? { file_size: mediaItem.file_size, fileSize: mediaItem.file_size } : {}),
                metadata: mediaMeta,
                width: resolvedWidth,
                height: resolvedHeight,
                ratio,
                aspectRatio: ratio,
                status: mediaItem.status ?? null,
                error_message: mediaItem.error_message ?? null,
                create_time: mediaItem.create_time || mediaItem.workflow_media_created_at || null,
                created_at: mediaItem.workflow_media_created_at || mediaItem.create_time || null,
            };
        };

        return workflows.map((workflow) => {
            const media = primaryMediaByWorkflowId.get(workflow.id) || null;
            const primaryMediaId = media?.mediaId || media?.media_id || media?.id || null;
            const rawCandidates = cappedCandidatesByWorkflow.get(workflow.id) || [];
            const allRawVersions = rawCandidatesByWorkflow.get(workflow.id) || [];
            const configSourceMedia = media || rawCandidates.find((c) => c?.generation_config) || null;
            const generationInfo = configSourceMedia?.generation_config
                ? formatGenerationInfo(configSourceMedia.generation_config, configSourceMedia.id)
                : null;

            const candidates = rawCandidates.map((candidate) => {
                const candidateConfig = candidate?.generation_config
                    ? formatGenerationInfo(candidate.generation_config, candidate.id)
                    : generationInfo;
                const formatted = formatMediaEntry(candidate, workflow.id, candidateConfig?.aspect_ratio);
                if (candidate?.generation_config) {
                    formatted.generation_info = candidateConfig;
                }
                return formatted;
            });

            const versions = includeVersions
                ? [...allRawVersions]
                    .sort((a, b) => {
                        const av = Number(a?.version_number ?? a?.versionNumber);
                        const bv = Number(b?.version_number ?? b?.versionNumber);
                        const aHasVer = Number.isFinite(av) && av > 0;
                        const bHasVer = Number.isFinite(bv) && bv > 0;
                        if (aHasVer && bHasVer && av !== bv) return av - bv;
                        const ats = String(a?.workflow_media_created_at || a?.created_at || a?.create_time || "");
                        const bts = String(b?.workflow_media_created_at || b?.created_at || b?.create_time || "");
                        return ats < bts ? -1 : ats > bts ? 1 : 0;
                    })
                    .map((verItem) => {
                        const verConfig = verItem?.generation_config
                            ? formatGenerationInfo(verItem.generation_config, verItem.id)
                            : generationInfo;
                        const formatted = formatMediaEntry(verItem, workflow.id, verConfig?.aspect_ratio);
                        if (verItem?.generation_config) {
                            formatted.generation_info = verConfig;
                        }
                        return formatted;
                    })
                : null;

            const sourceType =
                workflow.source_type ||
                workflow.sourceType ||
                (workflow.workflow_type ? String(workflow.workflow_type).toLowerCase() : null);
            const compatWorkflowType =
                workflow.workflow_type || (sourceType ? String(sourceType).toUpperCase() : null);

            const containerRecord = {
                id: workflow.id,
                project_id: workflow.project_id,
                user_id: workflow.user_id,
                folder_id: workflow.folder_id || null,
                display_name: workflow.display_name,
                primary_media_id: primaryMediaId,
                primaryMediaId: primaryMediaId,
                favorited: !!workflow.favorited,
                source_type: sourceType,
                source_asset_id: workflow.source_asset_id ?? workflow.sourceAssetId ?? null,
                metadata: workflow.metadata && typeof workflow.metadata === "object" ? workflow.metadata : {},
                workflow_type: compatWorkflowType,
                create_time: workflow.create_time,
            };

            return {
                ...(includeVersions ? { asset: containerRecord } : {}),
                workflow: containerRecord,
                primary_media: media
                    ? formatMediaEntry(media, workflow.id, generationInfo?.aspect_ratio)
                    : null,
                candidates,
                ...(includeVersions ? { versions } : {}),
                generation_info: generationInfo
                    ? {
                        ...generationInfo,
                        aspect_ratio: generationInfo.aspect_ratio || (media?.width && media?.height ? calculateAspectRatio(media.width, media.height) : "1:1"),
                        ratio: generationInfo.aspect_ratio || (media?.width && media?.height ? calculateAspectRatio(media.width, media.height) : "1:1"),
                    }
                    : null,
            };
        });
    }

    // ── Public API ────────────────────────────────────────────────────────────

    /**
     * Get paginated assets (media items) for a project.
     * Used by getAssets controller.
     */
    async getAssets(userId, projectId, { limit = 30, offset = 0 } = {}) {
        const traceId = randomUUID();
        const start = Date.now();

        const project = await this.db.projects.findById(projectId);
        if (!project) {
            throw new GenerationNotFoundError("Project not found", { resourceId: projectId });
        }

        const isOwner = project.user_id === userId;
        if (!isOwner) {
            log("getAssets", "foreign_denied", { traceId, userId, resourceId: projectId, resourceType: "project" });
            throw new GenerationNotFoundError("Project not found", { resourceId: projectId });
        }

        const items = await this.db.media.findByProjectPaginated(projectId, {
            limit: Number(limit), offset: Number(offset),
        });

        log("getAssets", "success", { traceId, durationMs: Date.now() - start, userId, projectId, count: items.length });
        return { data: items, hasMore: items.length === Number(limit) };
    }

    /**
     * Get paginated user library (workflows + primary media + generation config).
     * Used by getUserLibrary controller.
     */
    async getUserLibrary(userId, { projectId = null, limit = 30, offset = 0 } = {}) {
        const traceId = randomUUID();
        const start = Date.now();

        const parsedLimit  = Math.min(Math.max(Number(limit) || 30, 1), 100);
        const parsedOffset = Math.max(Number(offset) || 0, 0);

        const projectIds = await this.#getOwnedProjectIds(userId, projectId);
        if (projectIds.length === 0) {
            log("getUserLibrary", "success", { traceId, durationMs: Date.now() - start, userId, count: 0 });
            return { data: [], total: 0, hasMore: false };
        }

        const { workflows, total } = await this.#assetRepo().findByProjectsPaginated(projectIds, {
            limit: parsedLimit, offset: parsedOffset,
        });

        const data = await this.#buildLibraryPayload(workflows || []);
        const payloadBytes = Buffer.byteLength(JSON.stringify(data), "utf8");

        log("getUserLibrary", "success", {
            traceId,
            durationMs: Date.now() - start,
            userId,
            total,
            count: data.length,
            payloadBytes,
        });
        return {
            data,
            total: total || 0,
            hasMore: parsedOffset + data.length < (total || 0),
        };
    }

    /**
     * Get detail for a single workflow (with primary media + generation config).
     * Used by getLibraryWorkflowDetail controller.
     */
    async getWorkflowDetail(userId, workflowId) {
        const traceId = randomUUID();
        const start = Date.now();

        const projectIds = await this.#getOwnedProjectIds(userId);
        if (projectIds.length === 0) {
            throw new GenerationNotFoundError("Workflow not found", { resourceId: workflowId });
        }

        const assetRepo = this.#assetRepo();
        let workflow = null;
        if (typeof assetRepo?.findByIdInProjects === "function") {
            workflow = await assetRepo.findByIdInProjects(workflowId, projectIds);
        } else if (typeof assetRepo?.findById === "function") {
            const assetDto = await getAssetById({
                assetId: workflowId,
                assetRepository: assetRepo,
                assetMediaRepository: this.#assetMediaRepo() || {},
                mediaRepository: this.db?.media || {},
            });
            if (assetDto && projectIds.includes(assetDto.projectId)) {
                workflow = {
                    id: assetDto.id,
                    project_id: assetDto.projectId,
                    user_id: assetDto.userId,
                    folder_id: assetDto.folderId,
                    display_name: assetDto.name,
                    primary_media_id: assetDto.primaryMediaId,
                    favorited: assetDto.favorited,
                    source_type: assetDto.sourceType,
                    source_asset_id: assetDto.sourceAssetId,
                    metadata: assetDto.metadata,
                    workflow_type: assetDto.workflowType,
                    create_time: assetDto.createdAt,
                };
            }
        }
        if (!workflow) {
            throw new GenerationNotFoundError("Workflow not found", { resourceId: workflowId });
        }

        const [entry] = await this.#buildLibraryPayload([workflow], { includeVersions: true });

        log("getWorkflowDetail", "success", { traceId, durationMs: Date.now() - start, userId, workflowId });
        return entry || null;
    }

    /**
     * Returns ordered version history for an owned asset container.
     */
    async getAssetVersions(userId, assetId) {
        const detail = await this.getWorkflowDetail(userId, assetId);
        return {
            assetId,
            versions: Array.isArray(detail?.versions) ? detail.versions : [],
        };
    }

    /**
     * Delete a generation workflow record.
     * Used by deleteGeneration controller.
     */
    async deleteGeneration(userId, workflowId) {
        const traceId = randomUUID();
        const start = Date.now();

        const assetRepo = this.#assetRepo();
        if (userId) {
            const projectIds = await this.#getOwnedProjectIds(userId);
            if (projectIds.length === 0) {
                throw new GenerationNotFoundError("Workflow not found", { resourceId: workflowId });
            }
            const workflow = await assetRepo.findByIdInProjects(workflowId, projectIds);
            if (!workflow) {
                throw new GenerationNotFoundError("Workflow not found", { resourceId: workflowId });
            }
        }

        await assetRepo.deleteById(workflowId);

        log("deleteGeneration", "success", { traceId, durationMs: Date.now() - start, userId, workflowId });
        return { ok: true };
    }

    /**
     * Update a generation workflow record.
     * Used by updateGeneration controller.
     */
    async updateGeneration(userId, workflowId, patch) {
        const traceId = randomUUID();
        const start = Date.now();

        const updated = await this.#assetRepo().updateById(workflowId, patch);

        log("updateGeneration", "success", { traceId, durationMs: Date.now() - start, userId, workflowId });
        return { ok: true, data: updated };
    }

    /**
     * Lists assets (workflows) for a project with optional folder filtering and cursor pagination.
     * Task F-T7 (Scenario 9).
     *
     * @param {Object} params
     * @param {string} params.userId
     * @param {string} params.projectId
     * @param {string} [params.folderId]
     * @param {boolean|string} [params.includeDescendants]
     * @param {number|string} [params.limit]
     * @param {string} [params.cursor]
     * @returns {Promise<{ items: Object[], nextCursor: string|null }>}
     */
    async listProjectAssets({ userId, projectId, folderId, includeDescendants, limit, cursor }) {
        if (!userId) {
            throw new AppError("Authentication required", 401);
        }
        if (!projectId) {
            const err = new AppError("projectId is required", 400);
            err.errorCode = "VALIDATION_ERROR";
            throw err;
        }

        // Ownership check: project must belong to user (404 on missing or foreign)
        const ownedProjects = await this.db.projects.findByUser(userId, projectId);
        if (!ownedProjects || ownedProjects.length === 0) {
            const err = new AppError("Project not found", 404);
            err.errorCode = "NOT_FOUND";
            throw err;
        }

        let targetFolderIds = null;
        let folderIdNull = false;

        if (folderId !== undefined && folderId !== null && folderId !== "") {
            const trimmed = String(folderId).trim();
            if (trimmed.toLowerCase() === "none") {
                folderIdNull = true;
            } else {
                const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
                const isTestId = envConfig.isTest && /^[a-zA-Z0-9_-]{1,64}$/.test(trimmed);
                if (!UUID_RE.test(trimmed) && !isTestId) {
                    const err = new AppError(`Invalid folderId: "${folderId}"`, 400);
                    err.errorCode = "VALIDATION_ERROR";
                    throw err;
                }

                // Verify folder is usable by this user in this project
                const folder = await this.db.folders.findOwnedInProject(trimmed, projectId, userId);
                if (!folder) {
                    const err = new AppError(`Folder not found in project: ${folderId}`, 404);
                    err.errorCode = "NOT_FOUND";
                    throw err;
                }

                const shouldIncludeDescendants = includeDescendants === true || includeDescendants === "true";
                if (shouldIncludeDescendants) {
                    const allFolders = await this.db.folders.listByProject(projectId, userId);
                    const childrenMap = indexFolderChildren(allFolders || []);
                    const descendantSet = collectFolderDescendantIds(childrenMap, trimmed);
                    targetFolderIds = Array.from(descendantSet);
                } else {
                    targetFolderIds = [trimmed];
                }
            }
        }

        let decodedCursor = null;
        if (cursor) {
            try {
                const str = Buffer.from(String(cursor), "base64").toString("utf8");
                decodedCursor = JSON.parse(str);
            } catch {
                const err = new AppError("Invalid cursor format", 400);
                err.errorCode = "VALIDATION_ERROR";
                throw err;
            }
        }

        const maxLimit = envConfig.assetListMaxLimit;
        const parsedLimit = Number(limit) || 50;
        const clampedLimit = Math.min(Math.max(1, parsedLimit), maxLimit);

        const assetRepo = this.#assetRepo();
        const assetMediaRepo = this.#assetMediaRepo();
        if (
            typeof assetRepo?.listProjectAssets !== "function" &&
            typeof assetRepo?.findByProject === "function" &&
            !decodedCursor &&
            (!targetFolderIds || targetFolderIds.length <= 1)
        ) {
            const hydratedAssets = await listProjectAssetsTool({
                projectId,
                limit: clampedLimit,
                offset: 0,
                folderId: folderIdNull ? null : (targetFolderIds ? targetFolderIds[0] : undefined),
                assetRepository: assetRepo,
                assetMediaRepository: assetMediaRepo || {},
                mediaRepository: this.db?.media || {},
            });
            return {
                items: hydratedAssets.map(toAssetDto),
                nextCursor: null,
            };
        }

        const rawItems = await assetRepo.listProjectAssets(projectId, {
            folderIds: targetFolderIds,
            folderIdNull,
            limit: clampedLimit,
            cursor: decodedCursor,
        });

        let nextCursor = null;
        let items = rawItems || [];
        if (items.length > clampedLimit) {
            items = items.slice(0, clampedLimit);
            const last = items[items.length - 1];
            const cursorPayload = {
                createTime: last.create_time || last.created_at,
                id: last.id,
            };
            nextCursor = Buffer.from(JSON.stringify(cursorPayload)).toString("base64");
        }

        const workflowIds = items.map((it) => it.id).filter(Boolean);
        if (workflowIds.length > 0) {
            const findRelations =
                typeof assetMediaRepo?.findByAssetIds === "function"
                    ? (ids) => assetMediaRepo.findByAssetIds(ids)
                    : typeof assetMediaRepo?.findByWorkflowIds === "function"
                        ? (ids) => assetMediaRepo.findByWorkflowIds(ids)
                        : null;

            if (!findRelations && typeof assetMediaRepo?.findByAsset === "function") {
                items = await Promise.all(
                    items.map(async (it) => {
                        const primary = await getAssetPrimaryMedia(it.id, {
                            assetMediaRepository: assetMediaRepo,
                            mediaRepository: this.db?.media || {},
                        });
                        return {
                            ...it,
                            primaryMediaId: primary?.mediaId || primary?.id || null,
                            ...(primary?.versionNumber !== undefined ? { versionNumber: primary.versionNumber } : {}),
                            ...(primary?.parentMediaId !== undefined ? { parentMediaId: primary.parentMediaId } : {}),
                        };
                    })
                );
            } else if (!findRelations) {
                genLogger.error(
                    {
                        operation: "GenerationService.listProjectAssets",
                        projectId,
                        assetCount: workflowIds.length,
                    },
                    "AssetMedia repository is required for primary media resolution but is not available"
                );
                const err = new AppError("AssetMedia repository is unavailable", 500);
                err.errorCode = "DEPENDENCY_ERROR";
                throw err;
            } else {
                try {
                    const relations = await findRelations(workflowIds);
                    const primaryByAssetId = new Map();
                    for (const r of relations || []) {
                        const wfId = r.assetId || r.asset_id || r.workflowId || r.workflow_id;
                        const mediaId = r.mediaId || r.media_id || r.id;
                        if (wfId && (r.is_primary || r.isPrimary) && !primaryByAssetId.has(wfId)) {
                            primaryByAssetId.set(wfId, {
                                primaryMediaId: mediaId,
                                versionNumber: r.version_number ?? r.versionNumber ?? null,
                                parentMediaId: r.parent_media_id ?? r.parentMediaId ?? null,
                            });
                        }
                    }
                    items = items.map((it) => {
                        const primary = primaryByAssetId.get(it.id);
                        return {
                            ...it,
                            primaryMediaId: primary?.primaryMediaId || null,
                            ...(primary?.versionNumber !== undefined ? { versionNumber: primary.versionNumber } : {}),
                            ...(primary?.parentMediaId !== undefined ? { parentMediaId: primary.parentMediaId } : {}),
                        };
                    });
                } catch (err) {
                    genLogger.error(
                        {
                            operation: "GenerationService.listProjectAssets",
                            projectId,
                            workflowCount: workflowIds.length,
                            err: err.message,
                        },
                        "Failed to fetch workflow_media relations for project assets"
                    );
                    throw err;
                }
            }
        }

        return {
            items: items.map(toAssetDto),
            nextCursor,
        };
    }
}
