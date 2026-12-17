/**
 * ProjectReadService
 * @owns System 8: Workspace — project read and aggregation service
 */
import { ProjectRepository } from "../db/ProjectRepository.js";
import { FolderRepository } from "../db/FolderRepository.js";
import {
    getMediaRepository,
    getAssetMediaRepository,
    listProjectCharacters,
    listProjectElements,
    getAssetById,
} from "#media/tools";
import { getCatalog } from "#models/tools";
import { crudOperationLog, CrudServiceError, calculateAspectRatio, createLogger } from "#shared";

const projectLogger = createLogger("workspace:project_read");

function getCatalogPricing() {
    const catalog = getCatalog();
    const pricing = {};
    for (const m of catalog) {
        if (m.retailPricing) {
            pricing[m.modelFamily || m.id] = m.retailPricing;
        }
    }
    return pricing;
}

const APP_CONFIG = {
    changeLogId: "2026-03-19-v1-3f4e036c-6a67-467f-a0e6-25cff0a0a8ab",
    get pricing() {
        return getCatalogPricing();
    },
};

function normalizeMediaStatus(status, url) {
    return status || (url ? "success" : "processing");
}

const LEGACY_SHEET_WORKFLOW_TYPES = new Set([
    "CHARACTER",
    "CHARACTER_SHEET",
    "ELEMENT",
    "ELEMENT_SHEET",
]);

const LEGACY_ENTITY_STEP_IDS = new Set([
    "character_sheet",
    "character_detail",
    "character_reference",
    "element_sheet",
    "element_reference",
]);

function isLegacySheetWorkflow(wf) {
    const wfType = String(wf?.workflow_type || wf?.workflowType || "").trim().toUpperCase();
    return LEGACY_SHEET_WORKFLOW_TYPES.has(wfType);
}

function resolveAssetSourceType(asset) {
    const rawSource = String(asset?.source_type || asset?.sourceType || "").trim().toLowerCase();
    if (rawSource === "upload" || rawSource === "generation") return rawSource;
    const rawLegacy = String(asset?.workflow_type || asset?.workflowType || "").trim().toLowerCase();
    if (rawLegacy === "upload") return "upload";
    return "generation";
}

function isUploadMediaItem({ wf, role, config, stepId }) {
    const isExplicitUpload =
        role === "original" ||
        config?.generation_type === "UPLOAD" ||
        stepId === "CAE" ||
        stepId === "upload";
    if (isExplicitUpload) return true;
    const isUploadAsset =
        String(wf?.source_type || wf?.sourceType || "").trim().toLowerCase() === "upload" ||
        String(wf?.workflow_type || wf?.workflowType || "").trim().toUpperCase() === "UPLOAD";
    if (!isUploadAsset) return false;
    const isEditedOrGenerated = Boolean(
        config ||
        role === "output" ||
        role === "edit" ||
        (typeof stepId === "string" && stepId.trim() !== "")
    );
    return !isEditedOrGenerated;
}

export class ProjectReadService {
    constructor({ db, folderService = null } = {}) {
        this.db = db || {};
        this.folderService = folderService;
        this._defaultProjectRepo = null;
        this._defaultFolderRepo = null;
    }

    _getProjectRepo() {
        if (this.db?.projects?.findById) return this.db.projects;
        if (!this._defaultProjectRepo) this._defaultProjectRepo = new ProjectRepository();
        return this._defaultProjectRepo;
    }

    _getFolderRepo() {
        if (this.db?.folders?.listByProject) return this.db.folders;
        if (!this._defaultFolderRepo) this._defaultFolderRepo = new FolderRepository();
        return this._defaultFolderRepo;
    }

    async getProjectData({ projectId, userId }) {
        const started = Date.now();
        const operation = "getProjectData";

        if (!projectId || projectId === "null" || projectId === "undefined") {
            crudOperationLog({ operation, status: "ok", durationMs: Date.now() - started });
            return {
                projectName: "Unknown Project",
                projectId: null,
                assets: [],
                trashedAssets: [],
                workflows: [],
                trashedWorkflows: [],
                media: [],
                elements: [],
                characters: [],
                folders: [],
                collections: [],
            };
        }

        let projectData = null;
        try {
            projectData = await this._getProjectRepo().findById(projectId, "project_name, user_id");
        } catch (err) {
            projectLogger.error({ event: "project_read.project_query_error", err: err?.message || String(err) }, "Project query error");
            throw new CrudServiceError("Project not found", { statusCode: 404, errorCode: "PROJECT_NOT_FOUND" });
        }

        if (!projectData) {
            throw new CrudServiceError("Project not found", { statusCode: 404, errorCode: "PROJECT_NOT_FOUND" });
        }

        if (!projectData.user_id || projectData.user_id !== userId) {
            crudOperationLog({
                operation: "getProjectData",
                status: "error",
                userId,
                resourceId: projectId,
                resourceType: "project",
                errorCode: "NOT_FOUND",
                message: "Project not found",
            });
            throw new CrudServiceError("Project not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
            });
        }

        const projectName = projectData?.project_name || "Unknown Project";

        // Fetch assets, media, and folders concurrently
        const assetsRepo = this.db?.assets || this.db?.workflows;
        const [workflowsResult, mediaResult, foldersResult] = await Promise.all([
            assetsRepo?.findByProject
                ? assetsRepo
                      .findByProject(projectId, {
                          select: "id, display_name, create_time, favorited, source_type, source_asset_id, folder_id, metadata",
                          order: { column: "create_time", ascending: false },
                          partitioned: true,
                      })
                      .catch((err) => {
                          projectLogger.error({ event: "project_read.workflow_query_error", err: err?.message || String(err) }, "Asset query error");
                          return { active: [], trashed: [] };
                      })
                : { active: [], trashed: [] },
            (this.db?.media?.findByProjectAll
                ? this.db.media.findByProjectAll(projectId)
                : getMediaRepository().findByProjectAll(projectId)
            ).catch((err) => {
                projectLogger.error({ event: "project_read.media_query_error", err: err?.message || String(err) }, "Media query error");
                return [];
            }),
            this.folderService?.list
                ? this.folderService.list({ projectId, userId }).then((r) => r.items || []).catch(() => [])
                : this._getFolderRepo().listByProject(projectId, userId).catch(() => []),
        ]);

        const rawActiveWorkflows = Array.isArray(workflowsResult)
            ? workflowsResult
            : (workflowsResult?.active || []);
        const rawTrashed = Array.isArray(workflowsResult)
            ? []
            : (workflowsResult?.trashed || []);

        const workflows = rawActiveWorkflows.filter((w) => !isLegacySheetWorkflow(w));
        const rawTrashedWorkflows = rawTrashed.filter((w) => !isLegacySheetWorkflow(w));

        const mediaItems = mediaResult || [];
        const mediaById = new Map();
        for (const m of mediaItems) {
            if (m?.id) mediaById.set(m.id, m);
        }

        const workflowIds = workflows.map((w) => w.id);
        const trashedWorkflowIds = rawTrashedWorkflows.map((w) => w.id);
        const trashedWorkflowIdSet = new Set(trashedWorkflowIds);
        const allWorkflowIds = [...workflowIds, ...trashedWorkflowIds];
        const allWorkflowIdSet = new Set(allWorkflowIds);

        const primaryMediaByWorkflowId = new Map();
        const relationsByMediaId = new Map();

        const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia || getAssetMediaRepository();
        const findRelationsFn =
            typeof assetMediaRepo?.findRelationsByAssetIds === "function"
                ? (ids) => assetMediaRepo.findRelationsByAssetIds(ids)
                : typeof assetMediaRepo?.findRelationsByWorkflowIds === "function"
                    ? (ids) => assetMediaRepo.findRelationsByWorkflowIds(ids)
                    : () => Promise.resolve([]);

        // Reuse project-wide media cache for character/element media hydration, falling back to DB for off-project media
        const entityMediaRepo = {
            findById: async (id) => {
                if (mediaById.has(id)) return mediaById.get(id);
                if (typeof this.db?.media?.findById === "function") {
                    const record = await this.db.media.findById(id).catch(() => null);
                    if (record?.id) mediaById.set(record.id, record);
                    return record;
                }
                if (typeof this.db?.media?.findByIds === "function") {
                    const records = await this.db.media.findByIds([id]).catch(() => []);
                    const match = (records || []).find((m) => m?.id === id) || null;
                    if (match?.id) mediaById.set(match.id, match);
                    return match;
                }
                return null;
            },
            findByIds: async (ids = []) => {
                const found = [];
                const missing = [];
                for (const id of ids) {
                    if (mediaById.has(id)) {
                        found.push(mediaById.get(id));
                    } else {
                        missing.push(id);
                    }
                }
                if (missing.length > 0 && typeof this.db?.media?.findByIds === "function") {
                    const extra = await this.db.media.findByIds(missing).catch(() => []);
                    for (const m of extra || []) {
                        if (m?.id) {
                            if (!mediaById.has(m.id)) mediaById.set(m.id, m);
                            found.push(m);
                        }
                    }
                } else if (missing.length > 0 && typeof this.db?.media?.findById === "function") {
                    for (const id of missing) {
                        const record = await this.db.media.findById(id).catch(() => null);
                        if (record) {
                            if (record.id && !mediaById.has(record.id)) mediaById.set(record.id, record);
                            found.push(record);
                        }
                    }
                }
                return found;
            },
        };

        const characterRepo =
            typeof this.db?.characters?.findByProject === "function"
                ? this.db.characters
                : typeof this.db?.characters?.findByProjectOrWorkflowIds === "function"
                    ? { findByProject: (pid) => this.db.characters.findByProjectOrWorkflowIds({ projectId: pid }) }
                    : null;

        const characterMediaRepo =
            typeof this.db?.characterMedia?.findByCharacterIds === "function"
                ? {
                      findByCharacterIds: (ids) =>
                          this.db.characterMedia.findByCharacterIds(ids).catch((err) => {
                              projectLogger.warn(
                                  { event: "project_read.character_media_query_warn", err: err?.message || String(err) },
                                  "Character media relation query warning"
                              );
                              return [];
                          }),
                  }
                : typeof this.db?.characterMedia?.findByCharacter === "function"
                    ? this.db.characterMedia
                    : { findByCharacterIds: async () => [] };

        const elementRepo =
            typeof this.db?.elements?.findByProject === "function"
                ? this.db.elements
                : workflowIds.length > 0 && typeof this.db?.elements?.findByWorkflowIds === "function"
                    ? { findByProject: () => this.db.elements.findByWorkflowIds(workflowIds) }
                    : null;

        const elementMediaRepo =
            typeof this.db?.elementMedia?.findByElementIds === "function"
                ? {
                      findByElementIds: (ids) =>
                          this.db.elementMedia.findByElementIds(ids).catch((err) => {
                              projectLogger.warn(
                                  { event: "project_read.element_media_query_warn", err: err?.message || String(err) },
                                  "Element media relation query warning"
                              );
                              return [];
                          }),
                  }
                : typeof this.db?.elementMedia?.findByElement === "function"
                    ? this.db.elementMedia
                    : { findByElementIds: async () => [] };

        const [relationResult, charactersResult, elementsResult] = await Promise.all([
            allWorkflowIds.length > 0
                ? findRelationsFn(allWorkflowIds).catch((err) => {
                      projectLogger.warn(
                          { event: "project_read.workflow_media_query_warn", err: err?.message || String(err) },
                          "Asset media relation query warning"
                      );
                      return [];
                  })
                : Promise.resolve([]),
            characterRepo
                ? listProjectCharacters({
                      projectId,
                      characterRepository: characterRepo,
                      characterMediaRepository: characterMediaRepo,
                      mediaRepository: entityMediaRepo,
                  }).catch((err) => {
                      projectLogger.warn(
                          { event: "project_read.character_query_warn", err: err?.message || String(err) },
                          "Characters query warning"
                      );
                      return [];
                  })
                : Promise.resolve([]),
            elementRepo
                ? listProjectElements({
                      projectId,
                      elementRepository: elementRepo,
                      elementMediaRepository: elementMediaRepo,
                      mediaRepository: entityMediaRepo,
                  }).catch((err) => {
                      projectLogger.warn(
                          { event: "project_read.element_query_warn", err: err?.message || String(err) },
                          "Element query warning"
                      );
                      return [];
                  })
                : Promise.resolve([]),
        ]);

        for (const row of relationResult || []) {
            const relAssetId = row?.asset_id || row?.workflow_id || null;
            if (!relAssetId || !allWorkflowIdSet.has(relAssetId)) continue;
            const normalizedRel = {
                ...row,
                asset_id: relAssetId,
                workflow_id: relAssetId,
            };
            if (row?.media_id) {
                if (!relationsByMediaId.has(row.media_id)) {
                    relationsByMediaId.set(row.media_id, []);
                }
                relationsByMediaId.get(row.media_id).push(normalizedRel);
            }
            if (row?.is_primary && relAssetId && row?.media_id) {
                primaryMediaByWorkflowId.set(relAssetId, row.media_id);
            }
        }

        const charactersList = Array.isArray(charactersResult) ? charactersResult : [];
        const elementsList = Array.isArray(elementsResult) ? elementsResult : [];

        const entityLinkedMediaIds = new Set();
        for (const character of charactersList) {
            for (const m of character?.media || []) {
                const mId = m?.id || m?.media_id || m?.mediaId;
                if (mId) entityLinkedMediaIds.add(mId);
            }
        }
        for (const element of elementsList) {
            for (const m of element?.media || []) {
                const mId = m?.id || m?.media_id || m?.mediaId;
                if (mId) entityLinkedMediaIds.add(mId);
            }
        }

        const formattedWorkflows = workflows.map((wf) => {
            const displayName = wf.display_name || "Untitled Asset";
            const primaryMediaId = primaryMediaByWorkflowId.get(wf.id) || "";
            const sourceType = resolveAssetSourceType(wf);
            const legacyWorkflowType = wf.workflow_type || sourceType.toUpperCase();
            const sourceAssetId = wf.source_asset_id ?? wf.sourceAssetId ?? null;
            const assetMeta = wf.metadata && typeof wf.metadata === "object" && !Array.isArray(wf.metadata) ? wf.metadata : {};

            return {
                id: wf.id,
                asset_id: wf.id,
                workflow_id: wf.id,
                name: wf.id,
                display_name: displayName,
                projectId,
                source_type: sourceType,
                sourceType,
                source_asset_id: sourceAssetId,
                sourceAssetId,
                workflow_type: legacyWorkflowType,
                folder_id: wf.folder_id || null,
                folderId: wf.folder_id || null,
                primary_media_id: primaryMediaId,
                primaryMediaId: primaryMediaId,
                metadata: {
                    ...assetMeta,
                    displayName,
                    createTime: wf.create_time,
                    primaryMediaId: primaryMediaId,
                    favorited: !!wf.favorited,
                    folder_id: wf.folder_id || null,
                    folderId: wf.folder_id || null,
                    source_type: sourceType,
                    source_asset_id: sourceAssetId,
                },
            };
        });

        const workflowMap = new Map(workflows.map((w) => [w.id, w]));
        const trashedWorkflowMap = new Map(rawTrashedWorkflows.map((w) => [w.id, w]));
        const trashedMediaByWorkflowId = new Map();

        const formattedMedia = [];
        for (const m of mediaItems || []) {
            const mRelations = relationsByMediaId.get(m.id) || [];
            // Do NOT leak character-only or element-only media into general workflow/asset media list.
            // Media that ALSO belongs to an active/trashed container workflow stays visible on that workflow.
            if (mRelations.length === 0 && (entityLinkedMediaIds.has(m.id) || LEGACY_ENTITY_STEP_IDS.has(m.step_id))) {
                continue;
            }

            const config = Array.isArray(m.generation_config) ? m.generation_config[0] : (m.generation_config || null);
            const refs = (config?.references || []).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
            const mediaMeta = m.metadata && typeof m.metadata === "object" && !Array.isArray(m.metadata) ? m.metadata : {};
            const isAudio =
                m.media_type === "audio" ||
                (typeof m.mime_type === "string" && m.mime_type.toLowerCase().startsWith("audio/")) ||
                Boolean(m.url && /\.(mp3|wav|m4a|ogg|flac|aac|opus|weba)(\?|$)/i.test(m.url));
            const isVideo =
                !isAudio &&
                (m.media_type === "video" || Boolean(m.url && /\.(mp4|webm|mov|m4v)(\?|$)/i.test(m.url)));
            const resolvedMediaType = m.media_type || (isAudio ? "audio" : isVideo ? "video" : "image");
            const primaryRelation = mRelations[0] || null;
            const mediaWorkflowId = primaryRelation?.workflow_id || null;
            const mediaRole = primaryRelation?.role || null;

            const isTrashedMedia = trashedWorkflowIdSet.has(mediaWorkflowId);
            const wf = isTrashedMedia ? trashedWorkflowMap.get(mediaWorkflowId) : workflowMap.get(mediaWorkflowId);
            const isUpload = isUploadMediaItem({ wf, role: mediaRole, config, stepId: m.step_id });

            const imageGenerationImageInputs = isUpload
                ? undefined
                : refs.map((ref) => ({
                      imageInputType: ref.input_type || "IMAGE_INPUT_TYPE_BASE_IMAGE",
                      mediaId: ref.ref_media_id,
                  }));

            const promptParts = [];
            if (config?.prompt) promptParts.push({ text: config.prompt });
            refs.forEach((ref) => {
                if (ref.ref_media?.url) {
                    promptParts.push({
                        reference: {
                            media: {
                                mediaId: ref.ref_media_id,
                                url: ref.ref_media.url,
                            },
                        },
                    });
                }
            });

            const mediaObject = {
                name: m.id,
                id: m.id,
                url: m.url,
                file_url: m.url,
                status: normalizeMediaStatus(m.status, m.url),
                error: m.error_message || null,
                projectId,
                assetId: mediaWorkflowId,
                asset_id: mediaWorkflowId,
                workflowId: mediaWorkflowId,
                workflow_id: mediaWorkflowId,
                folder_id: wf?.folder_id || null,
                folderId: wf?.folder_id || null,
                version_number: primaryRelation?.version_number ?? null,
                versionNumber: primaryRelation?.version_number ?? null,
                parent_media_id: primaryRelation?.parent_media_id ?? null,
                parentMediaId: primaryRelation?.parent_media_id ?? null,
                role: mediaRole,
                mediaRole,
                is_primary: Boolean(primaryRelation?.is_primary || (primaryMediaByWorkflowId.get(mediaWorkflowId) === m.id)),
                isPrimary: Boolean(primaryRelation?.is_primary || (primaryMediaByWorkflowId.get(mediaWorkflowId) === m.id)),
                mediaType: resolvedMediaType,
                media_type: resolvedMediaType,
                ...(m.mime_type ? { mimeType: m.mime_type, mime_type: m.mime_type } : {}),
                ...(m.file_size !== undefined && m.file_size !== null ? { fileSize: m.file_size, file_size: m.file_size } : {}),
                metadata: { ...mediaMeta, ...(primaryRelation?.metadata || {}) },
                step_id: m.step_id,
                workflowStepId: m.step_id || (isUpload ? "upload" : "GEN"),
                create_time: m.create_time,
                createTime: m.create_time,
                generationConfig: config
                    ? {
                          prompt: config.prompt || "",
                          model: config.model || "",
                          aspectRatio: config.aspect_ratio || "",
                          generationType: config.generation_type || "",
                          seed: config.seed ?? null,
                          parameters: config.parameters ?? {},
                          references: refs.map((ref) => ({
                              url: ref.ref_media?.url || "",
                              asset_id: ref.ref_media_id,
                              role: ref.input_type || "IMAGE_INPUT_TYPE_BASE_IMAGE",
                          })),
                          dna: null,
                      }
                    : null,
                mediaMetadata: {
                    createTime: m.create_time,
                    requestData: {
                        promptInputs: config?.prompt
                            ? [{ textInput: config.prompt, structuredPrompt: { parts: promptParts } }]
                            : [],
                        clientPlatform: "CLIENT_PLATFORM_WEB",
                        imageGenerationRequestData: isUpload ? undefined : {},
                        imageGenerationImageInputs,
                    },
                    visibility: config?.visibility || "PRIVATE",
                },
            };

            const rawWidth = m.width !== undefined ? m.width : (mediaMeta.width ?? null);
            const rawHeight = m.height !== undefined ? m.height : (mediaMeta.height ?? null);
            const resolvedWidth = isAudio ? null : (rawWidth || (isVideo ? 1280 : 1024));
            const resolvedHeight = isAudio ? null : (rawHeight || (isVideo ? 720 : 1024));
            const resolvedRatio = isAudio
                ? null
                : (rawWidth && rawHeight)
                    ? calculateAspectRatio(rawWidth, rawHeight)
                    : (config?.aspect_ratio || (isVideo ? "16:9" : "1:1"));

            if (isAudio) {
                mediaObject.audio = {
                    url: m.url,
                    durationMs: m.duration_ms ?? mediaMeta.duration_ms ?? null,
                    codec: m.codec ?? mediaMeta.codec ?? null,
                    sampleRate: m.sample_rate ?? mediaMeta.sample_rate ?? null,
                    channels: m.channels ?? mediaMeta.channels ?? null,
                };
            } else if (isVideo) {
                mediaObject.video = {
                    generatedVideo: config
                        ? {
                              seed: config.seed ?? null,
                              model: config.model || "",
                              prompt: config.prompt || "",
                              aspectRatio: config.aspect_ratio || resolvedRatio,
                              url: m.url,
                          }
                        : null,
                    dimensions: { width: resolvedWidth, height: resolvedHeight },
                };
            } else {
                mediaObject.image = {
                    generatedImage:
                        !isUpload && config
                            ? {
                                  seed: config.seed ?? null,
                                  prompt: config.prompt || "",
                                  modelNameType: config.model || "",
                                  workflowId: mediaWorkflowId,
                                  aspectRatio: config.aspect_ratio || resolvedRatio,
                                  url: m.url,
                                  ...(config.edit_type ? { editType: config.edit_type } : {}),
                                  ...(config.source_media_id ? { sourceMediaId: config.source_media_id } : {}),
                              }
                            : null,
                    userUploadedImage: isUpload ? { aspectRatio: resolvedRatio } : undefined,
                    dimensions: { width: resolvedWidth, height: resolvedHeight },
                };
            }

            mediaObject.width = resolvedWidth;
            mediaObject.height = resolvedHeight;
            mediaObject.aspectRatio = resolvedRatio;
            mediaObject.ratio = resolvedRatio;
            mediaObject.dimensions = isAudio ? null : { width: resolvedWidth, height: resolvedHeight };
            mediaObject.params = {
                ratio: resolvedRatio,
                aspectRatio: resolvedRatio,
                width: resolvedWidth,
                height: resolvedHeight,
            };

            if (isTrashedMedia) {
                if (!trashedMediaByWorkflowId.has(mediaWorkflowId)) {
                    trashedMediaByWorkflowId.set(mediaWorkflowId, []);
                }
                trashedMediaByWorkflowId.get(mediaWorkflowId).push(mediaObject);
            } else {
                formattedMedia.push(mediaObject);
            }

            for (const otherRel of mRelations.slice(1)) {
                const otherAssetId = otherRel.asset_id || otherRel.workflow_id;
                if (otherAssetId && otherAssetId !== mediaWorkflowId) {
                    const otherIsTrashed = trashedWorkflowIdSet.has(otherAssetId);
                    const linkedWf = otherIsTrashed
                        ? trashedWorkflowMap.get(otherAssetId)
                        : workflowMap.get(otherAssetId);
                    const authenticStepId = m.step_id;
                    const isOtherUpload = isUploadMediaItem({
                        wf: linkedWf,
                        role: otherRel.role,
                        config,
                        stepId: m.step_id,
                    });

                    const otherMediaObj = {
                        ...mediaObject,
                        assetId: otherAssetId,
                        asset_id: otherAssetId,
                        workflowId: otherAssetId,
                        workflow_id: otherAssetId,
                        folder_id: linkedWf?.folder_id || null,
                        folderId: linkedWf?.folder_id || null,
                        version_number: otherRel.version_number ?? null,
                        versionNumber: otherRel.version_number ?? null,
                        parent_media_id: otherRel.parent_media_id ?? null,
                        parentMediaId: otherRel.parent_media_id ?? null,
                        role: otherRel.role,
                        mediaRole: otherRel.role,
                        is_primary: Boolean(otherRel.is_primary),
                        isPrimary: Boolean(otherRel.is_primary),
                        metadata: { ...mediaMeta, ...(otherRel.metadata || {}) },
                        step_id: authenticStepId,
                        workflowStepId: authenticStepId || (isOtherUpload ? "upload" : "GEN"),
                    };

                    if (otherIsTrashed) {
                        if (!trashedMediaByWorkflowId.has(otherAssetId)) {
                            trashedMediaByWorkflowId.set(otherAssetId, []);
                        }
                        trashedMediaByWorkflowId.get(otherAssetId).push(otherMediaObj);
                    } else {
                        formattedMedia.push(otherMediaObj);
                    }
                }
            }
        }

        const mediaByWfId = new Map();
        for (const item of formattedMedia) {
            const wId = item.workflowId || item.workflow_id;
            if (wId) {
                if (!mediaByWfId.has(wId)) mediaByWfId.set(wId, []);
                mediaByWfId.get(wId).push(item);
            }
        }

        const workflowsWithItems = formattedWorkflows.map((wf) => {
            const items = mediaByWfId.get(wf.id) || [];
            return {
                ...wf,
                items,
                media: items,
            };
        });

        const formattedTrashedWorkflows = (rawTrashedWorkflows || []).map((wf) => {
            const displayName = wf.display_name || "Untitled Asset";
            const primaryMediaId = primaryMediaByWorkflowId.get(wf.id) || "";
            const items = trashedMediaByWorkflowId.get(wf.id) || [];
            const sourceType = resolveAssetSourceType(wf);
            const legacyWorkflowType = wf.workflow_type || sourceType.toUpperCase();
            const sourceAssetId = wf.source_asset_id ?? wf.sourceAssetId ?? null;
            const assetMeta = wf.metadata && typeof wf.metadata === "object" && !Array.isArray(wf.metadata) ? wf.metadata : {};

            return {
                id: wf.id,
                asset_id: wf.id,
                workflow_id: wf.id,
                name: wf.id,
                display_name: displayName,
                projectId,
                source_type: sourceType,
                sourceType,
                source_asset_id: sourceAssetId,
                sourceAssetId,
                workflow_type: legacyWorkflowType,
                folder_id: wf.folder_id || null,
                folderId: wf.folder_id || null,
                primary_media_id: primaryMediaId,
                primaryMediaId: primaryMediaId,
                deleted_at: wf.deleted_at || null,
                deletedAt: wf.deleted_at || null,
                media: items,
                items,
                metadata: {
                    ...assetMeta,
                    displayName,
                    createTime: wf.create_time,
                    primaryMediaId: primaryMediaId,
                    favorited: !!wf.favorited,
                    folder_id: wf.folder_id || null,
                    folderId: wf.folder_id || null,
                    source_type: sourceType,
                    source_asset_id: sourceAssetId,
                    deleted_at: wf.deleted_at || null,
                    deletedAt: wf.deleted_at || null,
                },
            };
        });

        const rawFolders = Array.isArray(foldersResult) ? foldersResult : [];
        const formattedFolders = rawFolders.map((f) => {
            const count = f.assetCount !== undefined
                ? f.assetCount
                : f.asset_count !== undefined
                    ? f.asset_count
                    : (workflows || []).filter((w) => w.folder_id === f.id).length;
            return {
                id: f.id,
                projectId: f.projectId || f.project_id || projectId,
                parentId: f.parentId !== undefined ? f.parentId : (f.parent_id ?? null),
                name: f.name || "Untitled collection",
                color: f.color ?? null,
                description: f.description ?? null,
                position: f.position ?? 0,
                assetCount: count,
                createdAt: f.createdAt || f.created_at || f.create_time || null,
                updatedAt: f.updatedAt || f.updated_at || null,
            };
        });

        crudOperationLog({
            operation,
            status: "ok",
            durationMs: Date.now() - started,
            projectId,
            workflowCount: formattedWorkflows.length,
            mediaCount: formattedMedia.length,
            folderCount: formattedFolders.length,
        });

        return {
            projectName,
            projectId,
            assets: workflowsWithItems,
            trashedAssets: formattedTrashedWorkflows,
            workflows: workflowsWithItems,
            trashedWorkflows: formattedTrashedWorkflows,
            media: formattedMedia,
            elements: elementsList,
            characters: charactersList,
            folders: formattedFolders,
            collections: formattedFolders,
            appConfig: APP_CONFIG,
        };
    }

    async getWorkflowByMedia({ mediaId, userId, req = null }) {
        const started = Date.now();
        const operation = "getWorkflowByMedia";

        if (!mediaId) {
            throw new CrudServiceError("media_id is required", { statusCode: 400, errorCode: "VALIDATION_ERROR" });
        }

        const isAuthorized = await this._verifyMediaOwnership(mediaId, userId, req);
        if (!isAuthorized) {
            throw new CrudServiceError("Media not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
            });
        }

        if (this.db?.media?.findById) {
            await this.db.media.findById(mediaId, "id, project_id, status, url, create_time, error_message");
        }

        let workflowId = null;
        const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia;
        if (assetMediaRepo?.findByMedia) {
            const links = await assetMediaRepo.findByMedia(mediaId);
            workflowId = links?.[0]?.asset_id || links?.[0]?.workflow_id || null;
        }

        const assetsRepo = this.db?.assets || this.db?.workflows;
        const resolvedAssetRepo =
            typeof assetsRepo?.findById === "function"
                ? assetsRepo
                : typeof assetsRepo?.getWorkflow === "function"
                    ? { findById: (id) => assetsRepo.getWorkflow(id) }
                    : null;

        const resolvedAssetMediaRepo = assetMediaRepo || getAssetMediaRepository();
        const adaptedAssetMediaRepo =
            typeof resolvedAssetMediaRepo?.findByAsset === "function"
                ? resolvedAssetMediaRepo
                : typeof resolvedAssetMediaRepo?.findByWorkflow === "function"
                    ? { findByAsset: (id) => resolvedAssetMediaRepo.findByWorkflow(id) }
                    : typeof this.db?.media?.findByWorkflow === "function"
                        ? { findByAsset: (id) => this.db.media.findByWorkflow(id) }
                        : getAssetMediaRepository();

        let workflow = null;
        let items = [];
        if (workflowId) {
            if (resolvedAssetRepo) {
                const hydratedAsset = await getAssetById({
                    assetId: workflowId,
                    assetRepository: resolvedAssetRepo,
                    assetMediaRepository: adaptedAssetMediaRepo,
                    mediaRepository: this.db?.media || null,
                });
                if (hydratedAsset) {
                    workflow = hydratedAsset;
                    items = Array.isArray(hydratedAsset.media) ? hydratedAsset.media : [];
                }
            } else if (typeof adaptedAssetMediaRepo?.findByAsset === "function") {
                items = (await adaptedAssetMediaRepo.findByAsset(workflowId)) || [];
            }
        }

        crudOperationLog({ operation, status: "ok", durationMs: Date.now() - started, mediaId, assetId: workflowId, workflowId });

        return { asset: workflow, workflow, items };
    }

    async _verifyMediaOwnership(mediaId, userId, _req = null) {
        const mediaRepo = this.db?.media?.findOwnerByMediaId ? this.db.media : getMediaRepository();
        try {
            const ownerId = await mediaRepo.findOwnerByMediaId(mediaId);
            if (!ownerId || ownerId !== userId) return false;
            return true;
        } catch {
            return false;
        }
    }
}
