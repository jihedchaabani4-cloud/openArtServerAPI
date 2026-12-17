import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import * as mediaToolsNamespace from "#media/tools";
import * as mediaApiNamespace from "#media/api";
import {
    MediaError,
    MediaValidationError,
    MediaNotFoundError,
    MediaConflictError,
    ValidationError,
    UploadError,
    QuotaError,
    MediaRepository,
    AssetMediaRepository,
    configureMedia,
    getMediaRepository,
    getAssetMediaRepository,
    getStorageService,
    createPendingMedia,
    markMediaFailed,
    linkMediaToEntity,
    getMediaUrls,
    deleteMedia,
    MediaService,
    resolveMediaMetadata,
    isMediaInFlight,
    hasInFlightMedia,
    areAllWorkflowMediaFailed,
} from "#media/tools";
import { assetsRouter, charactersRouter, createUploadMiddleware, elementsRouter, mediaRouter } from "#media/api";
import { saveTypeRegistry, SAVE_TYPES, RETENTION_POLICIES } from "../../../src/systems/media/internal/media/services/saveTypes.js";
import { StorageService } from "../../../src/systems/media/internal/media/storage/StorageService.js";
import { StoragePathResolver } from "../../../src/systems/media/internal/media/storage/StoragePathResolver.js";
import { InMemoryStorageProvider } from "../../../src/systems/media/internal/media/storage/providers/InMemoryStorageProvider.js";
import { StorageValidationError } from "../../../src/systems/media/internal/errors.js";
import { getMediaService } from "../../../src/systems/media/internal/media/services/serviceAccessor.js";
import { MEDIA_IN_FLIGHT_STATUSES, isMediaFailed } from "../../../src/systems/media/internal/media/services/MediaLifecycleService.js";
import {
    handleGetMedia,
    listMedia as v1ListMedia,
    createMedia as v1CreateMedia,
    getMedia as v1GetMedia,
    deleteMedia as v1DeleteMedia,
} from "../../../src/systems/media/internal/media/controllers/mediaController.js";
import { toV1MediaDto } from "../../../src/systems/media/internal/media/tools.js";
import { handleDeleteMedia } from "../../../src/systems/media/internal/assets/controllers/assetMediaController.js";
import { assertOwns, IdentityForbiddenError, configureOwnershipResolvers } from "#identity/tools";
import { createOwnershipResolvers } from "../../../src/container.js";
const setIdentityDb = (targetDb) => configureOwnershipResolvers(createOwnershipResolvers(targetDb));
import { randomUUID } from "node:crypto";
import { AppError, calculateAspectRatio, decodeCursor, encodeCursor } from "#shared";

// ─── Source: mediaSystem.test.js ───
{
describe("System 4: Media & Storage — System Unit Tests", () => {
    describe("1. SaveTypeRegistry (Rule 11)", () => {
        it("contains standard save types with declarative policies", () => {
            const defaultType = saveTypeRegistry.get(SAVE_TYPES.DEFAULT);
            assert.ok(defaultType);
            assert.equal(defaultType.storageFolder, "uploads");
            assert.equal(defaultType.retention, RETENTION_POLICIES.PERMANENT);
            assert.ok(defaultType.allowedMimeTypes.includes("image/png"));

            const sheetType = saveTypeRegistry.get(SAVE_TYPES.CHARACTER_SHEET);
            assert.ok(sheetType);
            assert.equal(sheetType.storageFolder, "character-sheets");
            assert.ok(sheetType.allowedMimeTypes.includes("image/jpeg"));
            assert.ok(!sheetType.allowedMimeTypes.includes("video/mp4"));

            const elementRef = saveTypeRegistry.get(SAVE_TYPES.ELEMENT_REFERENCE);
            assert.ok(elementRef);
            assert.equal(elementRef.storageFolder, "element-references");
        });

        it("validates payload against MIME and size rules", () => {
            const validResult = saveTypeRegistry.validate(SAVE_TYPES.CHARACTER_SHEET, {
                mimeType: "image/png",
                sizeBytes: 1024 * 1024,
            });
            assert.equal(validResult.valid, true);

            const invalidMime = saveTypeRegistry.validate(SAVE_TYPES.CHARACTER_SHEET, {
                mimeType: "video/mp4",
                sizeBytes: 1024,
            });
            assert.equal(invalidMime.valid, false);
            assert.match(invalidMime.error, /MIME type "video\/mp4" is not allowed/);

            const oversized = saveTypeRegistry.validate(SAVE_TYPES.CHARACTER_SHEET, {
                mimeType: "image/png",
                sizeBytes: 50 * 1024 * 1024, // 50MB > 20MB limit
            });
            assert.equal(oversized.valid, false);
            assert.match(oversized.error, /exceeds maximum of/);
        });

        it("supports dynamic registration of new custom save types", () => {
            saveTypeRegistry.register("custom_sticker", {
                storageFolder: "stickers",
                allowedMimeTypes: ["image/webp"],
                maxSizeBytes: 5 * 1024 * 1024,
                retention: RETENTION_POLICIES.TEMPORARY_30D,
            });

            assert.equal(saveTypeRegistry.has("custom_sticker"), true);
            const stickerConfig = saveTypeRegistry.get("custom_sticker");
            assert.equal(stickerConfig.storageFolder, "stickers");
            assert.equal(stickerConfig.retention, RETENTION_POLICIES.TEMPORARY_30D);
        });
    });

    describe("2. Storage Provider & StorageService", () => {
        let memProvider;
        let storageService;

        beforeEach(() => {
            memProvider = new InMemoryStorageProvider({
                bucketName: "test-bucket",
                baseUrl: "https://cdn.example.com",
            });
            storageService = new StorageService("test-bucket", memProvider);
        });

        it("uploads and resolves public CDN URLs via InMemoryStorageProvider", async () => {
            const buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // PNG magic bytes
            const url = await storageService.upload("user123/uploads/image.png", buffer, {
                contentType: "image/png",
            });

            assert.equal(url, "https://cdn.example.com/test-bucket/user123/uploads/image.png");
            assert.equal(memProvider.has("user123/uploads/image.png"), true);
        });

        it("validates storage folders and builds canonical keys", () => {
            const key = storageService.buildKey({
                userId: "user_abc-123",
                folder: "character-sheets",
                filename: "pose.png",
            });
            assert.equal(key, "user_abc-123/character-sheets/pose.png");
        });

        it("rejects invalid storage folders with StorageValidationError", () => {
            assert.throws(() => {
                storageService.validateFolder("../malicious/traversal");
            }, StorageValidationError);
        });

        it("extracts storage key from full CDN URLs", () => {
            const extracted = storageService.extractKey("https://cdn.example.com/test-bucket/user123/uploads/pic.png");
            assert.equal(extracted, "user123/uploads/pic.png");
        });

        it("deletes single and batch files cleanly", async () => {
            const buf = Buffer.from([0xff, 0xd8, 0xff, 0xe0]); // JPEG
            await storageService.upload("file1.jpg", buf, { contentType: "image/jpeg" });
            await storageService.upload("file2.jpg", buf, { contentType: "image/jpeg" });

            assert.equal(memProvider.has("file1.jpg"), true);
            assert.equal(memProvider.has("file2.jpg"), true);

            const result = await storageService.deleteFiles(["file1.jpg", "file2.jpg"]);
            assert.equal(result.deletedCount, 2);
            assert.equal(memProvider.has("file1.jpg"), false);
            assert.equal(memProvider.has("file2.jpg"), false);
        });
    });

    describe("3. Media Tools Gateway (#media/tools)", () => {
        beforeEach(() => {
            AssetMediaRepository.enableTestMemoryFallback();
            AssetMediaRepository.clearMemory();
        });

        it("validates input when creating pending media", async () => {
            await assert.rejects(
                () => createPendingMedia({}),
                MediaValidationError
            );
        });

        it("validates input when marking media failed", async () => {
            await assert.rejects(
                () => markMediaFailed({}),
                MediaValidationError
            );
        });

        it("links media to asset container with canonical role", async () => {
            const link = await linkMediaToEntity({
                mediaId: "media-uuid-1",
                assetId: "asset-uuid-1",
                role: "edit",
                isPrimary: true,
            });

            assert.equal(link.mediaId, "media-uuid-1");
            assert.equal(link.assetId, "asset-uuid-1");
            assert.equal(link.workflowId, "asset-uuid-1");
            assert.equal(link.role, "edit");
            assert.equal(link.isPrimary, true);
        });

        it("handles empty array in getMediaUrls safely", async () => {
            const urls = await getMediaUrls([]);
            assert.deepEqual(urls, []);
        });

        it("validates mediaId when deleting media", async () => {
            await assert.rejects(
                () => deleteMedia({}),
                MediaValidationError
            );
        });
    });

    describe("4. Media Public API & Tools Sealed Surface (#media/api, #media/tools)", () => {
        it("seals #media/api to exact production /v1 surface (assetsRouter, charactersRouter, createUploadMiddleware, elementsRouter, mediaRouter)", () => {
            assert.deepEqual(
                Object.keys(mediaApiNamespace).sort(),
                ["assetsRouter", "charactersRouter", "createUploadMiddleware", "elementsRouter", "mediaRouter"]
            );
            assert.equal(typeof assetsRouter, "function");
            assert.equal(typeof charactersRouter, "function");
            assert.equal(typeof createUploadMiddleware, "function");
            assert.equal(typeof elementsRouter, "function");
            assert.equal(typeof mediaRouter, "function");

            for (const forbidden of [
                "mediaIngestRouter",
                "elementRoutes",
                "workflowsRouter",
                "resolveMiddlewarePolicy",
                "handleDeleteMedia",
                "handleGetMedia",
                "default",
            ]) {
                assert.equal(mediaApiNamespace[forbidden], undefined, `#media/api must not export ${forbidden}`);
            }
        });

        it("seals #media/tools to exact production surface (zero test hooks, storage internals, ingestion internals, or default bag)", () => {
            const expectedToolsExports = [
                "AssetAuthorizationService",
                "AssetMediaRepository",
                "AssetMediaService",
                "AssetRepository",
                "AssetService",
                "AssetUploadService",
                "CHARACTER_DETAIL_UPLOAD_POLICY",
                "CHARACTER_SHEET_UPLOAD_POLICY",
                "CharacterMediaRepository",
                "CharacterMediaService",
                "CharacterRepository",
                "CharacterService",
                "CharactersConflictError",
                "CharactersError",
                "CharactersNotFoundError",
                "CharactersUnauthorizedError",
                "CharactersValidationError",
                "ELEMENT_REFERENCE_UPLOAD_POLICY",
                "ElementAnalysisService",
                "ElementMediaRepository",
                "ElementMediaService",
                "ElementRepository",
                "ElementService",
                "ElementsConflictError",
                "ElementsError",
                "ElementsNotFoundError",
                "ElementsUnauthorizedError",
                "ElementsValidationError",
                "MEDIA_WORKFLOW_STATUS",
                "MediaConflictError",
                "MediaError",
                "MediaNotFoundError",
                "MediaQuotaError",
                "MediaRepository",
                "MediaService",
                "MediaStorageError",
                "MediaUploadError",
                "MediaUploadService",
                "MediaValidationError",
                "MediaWorkflowLifecycleService",
                "QuotaError",
                "UploadError",
                "ValidationError",
                "addCharacterMedia",
                "addElementMedia",
                "appendMediaToAsset",
                "areAllWorkflowMediaFailed",
                "assertAllowedMediaType",
                "assertMediaUsable",
                "completeMedia",
                "configureAssets",
                "configureCharacters",
                "configureElements",
                "configureMedia",
                "createAsset",
                "createAssetPlaceholderAtomic",
                "createCharacter",
                "createElement",
                "createMediaInAsset",
                "createPendingMedia",
                "deleteAsset",
                "deleteCharacter",
                "deleteElement",
                "deleteMedia",
                "formatCharacterMediaItem",
                "formatElementMediaItem",
                "getAssetById",
                "getAssetMediaRepository",
                "getAssetPrimaryMedia",
                "getAssetVisualMedia",
                "getCharacterById",
                "getCharacterPromptContext",
                "getElementById",
                "getElementPromptContext",
                "getMediaById",
                "getMediaRepository",
                "getMediaUrls",
                "getStorageService",
                "hasInFlightMedia",
                "isMediaInFlight",
                "isWorkflowReferenceQuotaError",
                "linkMediaToEntity",
                "listProjectAssets",
                "listProjectCharacters",
                "listProjectElements",
                "markMediaFailed",
                "persistExternalMedia",
                "removeCharacterMedia",
                "removeElementMedia",
                "resolveCharacterSheetMedia",
                "resolveElementCoverMedia",
                "resolveMediaMetadata",
                "setAssetPrimaryMedia",
                "setCharacterSheetMedia",
                "setElementCover",
                "toAssetDto",
                "updateAsset",
                "updateCharacter",
                "updateElement",
                "validateCharacterExists",
                "validateElementsExist",
            ].sort();

            assert.deepEqual(Object.keys(mediaToolsNamespace).sort(), expectedToolsExports);

            for (const forbidden of [
                "WorkflowAuthorizationService",
                "WorkflowMediaRepository",
                "WorkflowMediaService",
                "WorkflowRepository",
                "WorkflowService",
                "appendMediaToWorkflow",
                "createGenerationPlaceholderAtomic",
                "createMediaInWorkflow",
                "getWorkflowMediaRepository",
                "getWorkflowPrimaryMedia",
                "getWorkflowVisualMedia",
                "ASSET_MEDIA_ROLES",
                "normalizeAssetMediaRole",
                "inferAssetMediaRole",
                "resetActiveUploadsForTest",
                "resetInFlightBytesForTest",
                "getActiveUploadsCountForTest",
                "getInFlightBytesForTest",
                "setStorageService",
                "StorageService",
                "StoragePathResolver",
                "createStorageService",
                "IStorageProvider",
                "InMemoryStorageProvider",
                "SupabaseStorageProvider",
                "storagePathResolver",
                "StorageError",
                "StorageValidationError",
                "isStream",
                "MediaInspector",
                "SourceResolver",
                "SourceReader",
                "SourcePolicy",
                "extractImageMetadata",
                "extractVideoMetadata",
                "extractMediaMetadata",
                "createSizeLimitedMemoryStorage",
                "createPayloadTooLargeError",
                "saveTypeRegistry",
                "SAVE_TYPES",
                "RETENTION_POLICIES",
                "getSaveTypeRegistry",
                "DEFAULT_UPLOAD_POLICY",
                "GENERATED_OUTPUT_UPLOAD_POLICY",
                "ELEMENT_SHEET_UPLOAD_POLICY",
                "ELEMENT_SOURCES_UPLOAD_POLICY",
                "UPLOAD_POLICIES",
                "WORKFLOW_MEDIA_ROLES",
                "normalizeWorkflowMediaRole",
                "inferWorkflowMediaRole",
                "linkWorkflowMediaForCreatedRow",
                "markMediaStatus",
                "WORKFLOW_REFERENCE_QUOTA_PREFIX",
                "WORKFLOW_REFERENCE_QUOTA_PATTERN",
                "formatWorkflowReferenceQuotaMessage",
                "MEDIA_IN_FLIGHT_STATUSES",
                "isMediaFailed",
                "failWorkflowPendingMedia",
                "calculateAspectRatio",
                "getMediaUploadService",
                "getMediaService",
                "default",
            ]) {
                assert.equal(mediaToolsNamespace[forbidden], undefined, `#media/tools must not export ${forbidden}`);
            }
        });
    });
});
}

// ─── Source: mediaServiceContract.test.js ───
{
process.env.NODE_ENV = "test";


const VALID_PNG_1X1 = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
    0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
    0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
]);

function makeInMemoryMediaRepo({ failWith = null } = {}) {
    const rows = new Map();
    let seq = 0;

    return {
        rows,
        async createMedia(payload) {
            if (failWith) throw failWith;
            seq += 1;
            const row = {
                id: `media-${seq}`,
                project_id: payload.project_id ?? null,
                step_id: payload.step_id ?? "upload",
                url: payload.url,
                width: payload.width ?? 1024,
                height: payload.height ?? 1024,
                status: payload.status ?? "success",
                error_message: payload.error_message ?? null,
                ...payload,
            };
            rows.set(row.id, row);
            return row;
        },
        async findById(id) {
            if (failWith) throw failWith;
            return rows.get(id) ?? null;
        },
        async findByIds(ids) {
            if (failWith) throw failWith;
            return (ids || []).map((id) => rows.get(id)).filter(Boolean);
        },
        async findByUrl(url) {
            if (failWith) throw failWith;
            for (const row of rows.values()) {
                if (row.url === url) return row;
            }
            return null;
        },
        async findByProject(projectId, limit = 30, offset = 0) {
            if (failWith) throw failWith;
            const matching = [...rows.values()].filter((r) => r.project_id === projectId);
            return matching.slice(offset, offset + limit);
        },
        async findMediaOwnershipRecord(mediaId) {
            if (failWith) throw failWith;
            const row = rows.get(mediaId);
            if (!row) return null;
            return { id: row.id, project: { user_id: row.owner_user_id ?? null } };
        },
        async listAll({ projectId = null, limit = 500 } = {}) {
            if (failWith) throw failWith;
            const all = [...rows.values()].filter((r) => !projectId || r.project_id === projectId);
            return all.slice(0, limit).map(({ id, url, project_id }) => ({ id, url, project_id }));
        },
        async updateFields(id, fields) {
            if (failWith) throw failWith;
            const existing = rows.get(id);
            if (!existing) throw new Error(`Media ${id} not found`);
            const updated = { ...existing, ...fields };
            rows.set(id, updated);
            return updated;
        },
        async deleteById(id) {
            if (failWith) throw failWith;
            return rows.delete(id);
        },
    };
}

describe("Platform Media & Media-Ingestion Public Barrels", () => {
    it("exports sealed media-ingestion contract without leaking low-level ingestion internals or legacy classes", async () => {
        const ingestionBarrel = await import("#media/tools");

        assert.equal(typeof ingestionBarrel.MediaUploadService, "function");
        assert.equal(typeof ingestionBarrel.ValidationError, "function");
        assert.equal(typeof ingestionBarrel.UploadError, "function");
        assert.equal(typeof ingestionBarrel.QuotaError, "function");
        assert.equal(typeof ingestionBarrel.isWorkflowReferenceQuotaError, "function");

        assert.equal("BinaryIngestionService" in ingestionBarrel, false);
        assert.equal("MediaIngestionService" in ingestionBarrel, false);
        assert.equal("SourcePolicy" in ingestionBarrel, false);
        assert.equal("SourceReader" in ingestionBarrel, false);
        assert.equal("SourceResolver" in ingestionBarrel, false);
        assert.equal("MediaInspector" in ingestionBarrel, false);
    });

    it("exports the sealed platform media public contract", async () => {
        const mediaBarrel = await import("#media/tools");

        assert.equal(typeof mediaBarrel.MediaService, "function");
        assert.equal(typeof mediaBarrel.MediaWorkflowLifecycleService, "function");
        assert.equal(typeof mediaBarrel.MEDIA_WORKFLOW_STATUS, "object");
        assert.equal(typeof mediaBarrel.isMediaInFlight, "function");
        assert.equal(typeof mediaBarrel.hasInFlightMedia, "function");
        assert.equal(typeof mediaBarrel.areAllWorkflowMediaFailed, "function");
        assert.equal(typeof mediaBarrel.MediaConflictError, "function");
        assert.equal(typeof mediaBarrel.resolveMediaMetadata, "function");
    });
});

describe("MediaUploadService — StorageService Phase 1 Contract & Boundary Isolation", () => {
    it("throws on construction when storageService lacks required Phase 1 contract methods", async () => {
        const { MediaUploadService } = await import("#media/tools");

        assert.throws(() => new MediaUploadService(), /storageService/);
        assert.throws(() => new MediaUploadService({ storageService: {} }), /storageService/);
        assert.throws(
            () => new MediaUploadService({ storageService: { upload: () => {}, deleteFiles: () => {} } }),
            /buildKey|validateFolder/
        );
    });

    it("uploads via storageService.buildKey and storageService.validateFolder without touching storageService.paths", async () => {
        const { MediaUploadService } = await import("#media/tools");
        const provider = new InMemoryStorageProvider({ bucketName: "test-bucket" });
        const realStorage = new StorageService("test-bucket", provider);

        const strictStorageProxy = {
            upload: (...args) => realStorage.upload(...args),
            deleteFiles: (...args) => realStorage.deleteFiles(...args),
            buildKey: (...args) => realStorage.buildKey(...args),
            validateFolder: (...args) => realStorage.validateFolder(...args),
            get paths() {
                throw new Error("MediaUploadService must not access deprecated storageService.paths");
            },
        };

        const uploadService = new MediaUploadService({ storageService: strictStorageProxy });
        const { uploaded } = await uploadService.upload({
            files: [{ buffer: VALID_PNG_1X1, originalname: "avatar.png", mimetype: "image/png" }],
            userId: "user-42",
        });

        assert.equal(uploaded.length, 1);
        assert.match(uploaded[0].storageKey, /^user-42\/uploads\/\d+_[a-f0-9]+\.png$/);
        assert.equal(provider.has(uploaded[0].storageKey), true);

        await uploadService.discard([uploaded[0].storageKey]);
        await uploadService.discard([uploaded[0].storageKey]); // idempotent second call
        assert.equal(provider.has(uploaded[0].storageKey), false);
    });
});

describe("MediaService — Canonical public.media Ownership & Error Propagation", () => {
    it("throws on construction when neither mediaRepo nor db.media is provided", async () => {
        const { MediaService } = await import("#media/tools");

        assert.throws(() => new MediaService(), /mediaRepo|db\.media/);
        assert.throws(() => new MediaService({ db: {} }), /mediaRepo|db\.media/);
    });

    it("creates, queries, updates, and deletes public.media records without touching asset_media", async () => {
        const { MediaService } = await import("#media/tools");
        const mediaRepo = makeInMemoryMediaRepo();
        let workflowMediaTouched = false;

        const forbidProxy = new Proxy({}, {
            get() {
                workflowMediaTouched = true;
                throw new Error("MediaService must never access db.assetMedia or db.workflowMedia");
            },
        });

        const service = new MediaService({
            db: {
                media: mediaRepo,
                assetMedia: forbidProxy,
                workflowMedia: forbidProxy,
            },
        });

        const created = await service.createMedia({
            projectId: "proj-1",
            stepId: "upload",
            url: "https://cdn.example.com/u1/uploads/img.png",
            width: 800,
            height: 600,
            workflowId: "accidental-wf-id",
            role: "original",
            is_primary: true,
        });

        assert.equal(workflowMediaTouched, false, "MediaService must never write to workflow_media");
        assert.equal(created.project_id, "proj-1");
        assert.equal(created.width, 800);
        assert.equal(created.height, 600);
        assert.equal("workflowId" in created, false);
        assert.equal("workflow_id" in created, false);
        assert.equal("role" in created, false);
        assert.equal("is_primary" in created, false);

        const found = await service.findById(created.id);
        assert.equal(found.id, created.id);

        const byUrl = await service.findByUrl("https://cdn.example.com/u1/uploads/img.png");
        assert.equal(byUrl.id, created.id);

        const listed = await service.listAll({ projectId: "proj-1", limit: 10 });
        assert.equal(listed.length, 1);
        assert.equal(listed[0].id, created.id);

        const failed = await service.updateStatus(created.id, "failed", "Provider timeout");
        assert.equal(failed.status, "failed");
        assert.equal(failed.error_message, "Provider timeout");

        const deleted = await service.deleteById(created.id);
        assert.equal(deleted, true);
        assert.equal(await service.findById(created.id), null);
    });

    it("propagates database errors on read methods instead of silently returning null or empty arrays", async () => {
        const { MediaService } = await import("#media/tools");
        const mediaRepo = makeInMemoryMediaRepo({ failWith: new Error("db connection lost") });
        const service = new MediaService({ mediaRepo });

        await assert.rejects(() => service.findById("m-1"), /db connection lost/);
        await assert.rejects(() => service.findByIds(["m-1"]), /db connection lost/);
        await assert.rejects(() => service.findOwnershipRecord("m-1"), /db connection lost/);
    });

    it("getOwnedMedia enforces fail-closed ownership and returns formatted DTO only for owned media", async () => {
        const mediaRepo = makeInMemoryMediaRepo();
        const created = await mediaRepo.createMedia({
            project_id: "proj-alice",
            owner_user_id: "user-alice",
            step_id: "image_generation",
            url: "https://cdn.example.com/alice/out.png",
            width: 1280,
            height: 720,
            status: "success",
            error_message: null,
            create_time: "2026-01-01T12:00:00.000Z",
        });

        // 1. Default fail-closed ownership path (via mediaRepo.findMediaOwnershipRecord)
        const defaultService = new MediaService({ mediaRepo });

        const dto = await defaultService.getOwnedMedia({ mediaId: created.id, userId: "user-alice" });
        assert.deepEqual(dto, {
            id: created.id,
            project_id: "proj-alice",
            url: "https://cdn.example.com/alice/out.png",
            status: "success",
            media_type: "image",
            mime_type: null,
            file_size: null,
            width: 1280,
            height: 720,
            aspect_ratio: "16:9",
            error_message: null,
            metadata: {
                duration_ms: null,
                fps: null,
                has_audio: null,
                codec: null,
                thumbnail_url: null,
            },
            created_at: "2026-01-01T12:00:00.000Z",
        });

        // Foreign/unowned media fails closed with 404 MediaNotFoundError
        await assert.rejects(
            () => defaultService.getOwnedMedia({ mediaId: created.id, userId: "user-bob" }),
            (err) => err instanceof MediaNotFoundError && err.statusCode === 404
        );

        // Missing media returns 404 MediaNotFoundError
        await assert.rejects(
            () => defaultService.getOwnedMedia({ mediaId: "missing-media-id", userId: "user-alice" }),
            (err) => err instanceof MediaNotFoundError && err.statusCode === 404
        );

        // Empty mediaId throws 404 MediaNotFoundError
        await assert.rejects(
            () => defaultService.getOwnedMedia({ mediaId: "  ", userId: "user-alice" }),
            (err) => err instanceof MediaNotFoundError && err.statusCode === 404
        );

        // Missing userId fails closed with 401
        await assert.rejects(
            () => defaultService.getOwnedMedia({ mediaId: created.id, userId: null }),
            (err) => err instanceof AppError && err.statusCode === 401
        );

        // 2. Injected #identity/tools assertOwns integration
        setIdentityDb({
            media: mediaRepo,
            projects: {
                findByUser: async (userId, projectId) =>
                    userId === "user-alice" && projectId === "proj-alice"
                        ? [{ id: "proj-alice", user_id: "user-alice" }]
                        : [],
            },
        });

        try {
            const identityService = new MediaService({ mediaRepo, assertOwnsFn: assertOwns });
            const ownedViaIdentity = await identityService.getOwnedMedia({
                mediaId: created.id,
                userId: "user-alice",
            });
            assert.equal(ownedViaIdentity.id, created.id);

            await assert.rejects(
                () => identityService.getOwnedMedia({ mediaId: created.id, userId: "user-bob" }),
                (err) => err instanceof AppError && err.statusCode === 404
            );

            // When assertOwnsFn succeeds but repo row is gone, throws 404 MediaNotFoundError
            const serviceWithStub = new MediaService({
                mediaRepo,
                assertOwnsFn: async () => ({ id: "ghost-id" }),
            });
            await assert.rejects(
                () => serviceWithStub.getOwnedMedia({ mediaId: "ghost-id", userId: "user-alice" }),
                (err) => err instanceof MediaNotFoundError && err.statusCode === 404
            );
        } finally {
            setIdentityDb(null);
        }
    });

    it("handleGetMedia routes through MediaService: returns 200 DTO for owned, 403/404 for foreign, 404 for missing", async () => {
        const previousMediaService = getMediaService();
        const mediaRepo = makeInMemoryMediaRepo();
        const created = await mediaRepo.createMedia({
            project_id: "proj-owner",
            step_id: "upload",
            url: "https://cdn.example.com/owner/pic.png",
            width: 512,
            height: 512,
            status: "success",
            error_message: null,
            create_time: "2026-02-01T00:00:00.000Z",
        });

        const ownershipCalls = [];
        const testService = new MediaService({
            mediaRepo,
            assertOwnsFn: async (resourceType, mediaId, userId) => {
                ownershipCalls.push({ resourceType, mediaId, userId });
                if (userId === "user-forbidden") {
                    throw new IdentityForbiddenError("Forbidden");
                }
                if (userId !== "user-owner" || mediaId !== created.id) {
                    throw new AppError("Media not found", 404);
                }
                return created;
            },
        });

        configureMedia({ mediaService: testService });

        const invoke = async (req) => {
            let statusCode = 200;
            let body = null;
            const res = {
                status(code) {
                    statusCode = code;
                    return this;
                },
                json(payload) {
                    body = payload;
                    return this;
                },
            };
            await handleGetMedia(req, res);
            return { statusCode, body };
        };

        try {
            // 1. Owned media -> 200 DTO
            const owned = await invoke({ params: { id: created.id }, user: { id: "user-owner" } });
            assert.equal(owned.statusCode, 200);
            assert.equal(owned.body.ok, true);
            assert.deepEqual(owned.body.media, {
                id: created.id,
                project_id: "proj-owner",
                url: "https://cdn.example.com/owner/pic.png",
                status: "success",
                media_type: "image",
                mime_type: null,
                file_size: null,
                width: 512,
                height: 512,
                aspect_ratio: "1:1",
                error_message: null,
                metadata: {
                    duration_ms: null,
                    fps: null,
                    has_audio: null,
                    codec: null,
                    thumbnail_url: null,
                },
                created_at: "2026-02-01T00:00:00.000Z",
            });

            // 2. Foreign/unowned media -> 404 fail-closed
            const foreign = await invoke({ params: { id: created.id }, user: { id: "user-intruder" } });
            assert.equal(foreign.statusCode, 404);
            assert.equal(foreign.body.ok, false);
            assert.equal(foreign.body.errorCode, "NOT_FOUND");
            assert.equal(foreign.body.media, undefined);

            // 3. Explicit 403 forbidden error -> 403 fail-closed
            const forbidden = await invoke({ params: { id: created.id }, user: { id: "user-forbidden" } });
            assert.equal(forbidden.statusCode, 403);
            assert.equal(forbidden.body.ok, false);
            assert.equal(forbidden.body.media, undefined);

            // 4. Missing media -> 404
            const missing = await invoke({ params: { id: "non-existent" }, user: { id: "user-owner" } });
            assert.equal(missing.statusCode, 404);
            assert.equal(missing.body.ok, false);
            assert.equal(missing.body.errorCode, "NOT_FOUND");

            // 5. Missing id param -> 404
            const noId = await invoke({ params: {}, user: { id: "user-owner" } });
            assert.equal(noId.statusCode, 404);
            assert.equal(noId.body.ok, false);
            assert.equal(noId.body.errorCode, "NOT_FOUND");

            assert.equal(ownershipCalls.length, 4);
            assert.deepEqual(ownershipCalls[0], {
                resourceType: "media",
                mediaId: created.id,
                userId: "user-owner",
            });
        } finally {
            configureMedia({ mediaService: previousMediaService });
        }
    });
});

describe("MediaRepository — Ownership, Listing, and Stale Placeholder Queries", () => {
    it("findMediaOwnershipRecord returns the media row with project owner and propagates DB errors", async () => {
        const repo = new MediaRepository();
        repo.client = () => ({
            from: (table) => {
                assert.equal(table, "media");
                return {
                    select: () => ({
                        eq: (_col, val) => ({
                            maybeSingle: async () => {
                                if (val === "err-id") return { data: null, error: new Error("supabase timeout") };
                                if (val === "missing-id") return { data: null, error: null };
                                return { data: { id: val, project: { user_id: "owner-1" } }, error: null };
                            },
                        }),
                    }),
                };
            },
        });

        assert.equal(await repo.findMediaOwnershipRecord(null), null);
        assert.equal(await repo.findMediaOwnershipRecord("missing-id"), null);
        assert.deepEqual(await repo.findMediaOwnershipRecord("m-1"), {
            id: "m-1",
            project: { user_id: "owner-1" },
        });
        await assert.rejects(() => repo.findMediaOwnershipRecord("err-id"), /supabase timeout/);
    });

    it("listAll and findStalePlaceholders build scoped queries against media table", async () => {
        const repo = new MediaRepository();
        const filters = [];

        repo.client = () => ({
            from: (table) => {
                assert.equal(table, "media");
                const builder = {
                    select: (cols) => {
                        filters.push(["select", cols]);
                        return builder;
                    },
                    eq: (col, val) => {
                        filters.push(["eq", col, val]);
                        return builder;
                    },
                    in: (col, vals) => {
                        filters.push(["in", col, vals]);
                        return builder;
                    },
                    lt: (col, val) => {
                        filters.push(["lt", col, val]);
                        return builder;
                    },
                    limit: (n) => {
                        filters.push(["limit", n]);
                        return builder;
                    },
                    then: (resolve) => resolve({ data: [{ id: "m-1", url: "https://x/1.png", project_id: "p-1" }], error: null }),
                };
                return builder;
            },
        });

        const items = await repo.listAll({ projectId: "p-1", limit: 25 });
        assert.equal(items.length, 1);
        assert.deepEqual(filters, [
            ["select", "id, url, project_id"],
            ["eq", "project_id", "p-1"],
            ["limit", 25],
        ]);

        filters.length = 0;
        const stale = await repo.findStalePlaceholders("2026-01-01T00:00:00.000Z");
        assert.equal(stale.length, 1);
        assert.deepEqual(filters, [
            ["select", "id, status, create_time, project_id"],
            ["in", "status", ["processing", "pending"]],
            ["lt", "create_time", "2026-01-01T00:00:00.000Z"],
        ]);
    });

    it("findMediaStatusesByAssetIds batch-fetches, groups, deduplicates, and propagates DB errors", async () => {
        const repo = new AssetMediaRepository();
        let queryCount = 0;
        let queriedTable = null;
        let queriedIn = null;

        repo.client = () => ({
            from: (table) => {
                queryCount += 1;
                queriedTable = table;
                return {
                    select: () => ({
                        in: async (col, vals) => {
                            queriedIn = { col, vals };
                            if (vals.includes("wf-err")) {
                                return { data: null, error: new Error("batch status failure") };
                            }
                            return {
                                data: [
                                    { asset_id: "wf-1", media_id: "m-1", media: { id: "m-1", status: "processing", url: null } },
                                    { asset_id: "wf-1", media_id: "m-1", media: { id: "m-1", status: "processing", url: null } },
                                    { asset_id: "wf-2", media_id: "m-2", media: [{ id: "m-2", status: "failed", url: null }] },
                                    { asset_id: "wf-2", media_id: "m-3", media: { id: "m-3", status: "success", url: "https://cdn/3.png" } },
                                ],
                                error: null,
                            };
                        },
                    }),
                };
            },
        });

        const empty = await repo.findMediaStatusesByAssetIds([]);
        assert.equal(empty.size, 0);
        assert.equal(queryCount, 0);

        const result = await repo.findMediaStatusesByAssetIds(["wf-1", "wf-2", "wf-empty", "wf-1"]);
        assert.equal(queryCount, 1);
        assert.equal(queriedTable, "asset_media");
        assert.deepEqual(queriedIn, { col: "asset_id", vals: ["wf-1", "wf-2", "wf-empty"] });
        assert.deepEqual(result.get("wf-1"), [{ id: "m-1", status: "processing", url: null }]);
        assert.deepEqual(result.get("wf-2"), [
            { id: "m-2", status: "failed", url: null },
            { id: "m-3", status: "success", url: "https://cdn/3.png" },
        ]);
        assert.deepEqual(result.get("wf-empty"), []);

        await assert.rejects(() => repo.findMediaStatusesByAssetIds(["wf-err"]), /batch status failure/);
    });

    it("MediaRepository.reapIfOrphan uses reap_media_if_orphan RPC, preserves shared rows, and falls back when RPC is missing", async () => {
        const rpcCalls = [];
        let directDeleteId = null;

        const repoPreserve = new MediaRepository({
            rpc: async (fn, params) => {
                rpcCalls.push({ fn, params });
                return { data: { is_orphan: false, remaining_links: 2, storage_url: null }, error: null };
            },
            from: () => {
                throw new Error("must not call direct delete when RPC succeeds");
            },
        });
        const preserved = await repoPreserve.reapIfOrphan("m-shared");
        assert.deepEqual(rpcCalls, [{ fn: "reap_media_if_orphan", params: { p_media_id: "m-shared" } }]);
        assert.deepEqual(preserved, { deleted: false, isOrphan: false, remainingLinks: 2, storageUrl: null });

        const repoOrphan = new MediaRepository({
            rpc: async () => ({
                data: { is_orphan: true, remaining_links: 0, storage_url: "https://cdn/orphan.png" },
                error: null,
            }),
            from: () => {
                throw new Error("must not call direct delete when RPC succeeds");
            },
        });
        const reaped = await repoOrphan.reapIfOrphan("m-orphan");
        assert.deepEqual(reaped, { deleted: true, isOrphan: true, remainingLinks: 0, storageUrl: "https://cdn/orphan.png" });

        const repoFallback = new MediaRepository({
            rpc: async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function reap_media_if_orphan" } }),
            from: (table) => {
                assert.equal(table, "media");
                return {
                    delete: () => ({
                        eq: async (col, val) => {
                            assert.equal(col, "id");
                            directDeleteId = val;
                            return { error: null };
                        },
                    }),
                };
            },
        });
        const fallbackRes = await repoFallback.reapIfOrphan("m-fallback");
        assert.equal(directDeleteId, "m-fallback");
        assert.deepEqual(fallbackRes, { deleted: true, isOrphan: true, remainingLinks: 0, storageUrl: null });
    });

    it("ValidationError, UploadError, and QuotaError inherit from MediaError and AppError while preserving error contract", () => {
        const valErr = new ValidationError("Bad payload", { statusCode: 415, code: "UNSUPPORTED_MEDIA_TYPE", field: "file" });
        assert.ok(valErr instanceof ValidationError);
        assert.ok(valErr instanceof MediaError);
        assert.ok(valErr instanceof AppError);
        assert.equal(valErr.name, "ValidationError");
        assert.equal(valErr.statusCode, 415);
        assert.equal(valErr.code, "UNSUPPORTED_MEDIA_TYPE");
        assert.equal(valErr.errorCode, "UNSUPPORTED_MEDIA_TYPE");
        assert.equal(valErr.safeMessage, "Bad payload");
        assert.equal(valErr.field, "file");

        const upErr = new UploadError("Storage down", { statusCode: 502, code: "STORAGE_UPLOAD_ERROR", key: "k-1" });
        assert.ok(upErr instanceof UploadError);
        assert.ok(upErr instanceof MediaError);
        assert.ok(upErr instanceof AppError);
        assert.equal(upErr.name, "UploadError");
        assert.equal(upErr.statusCode, 502);
        assert.equal(upErr.code, "STORAGE_UPLOAD_ERROR");
        assert.equal(upErr.errorCode, "STORAGE_UPLOAD_ERROR");
        assert.equal(upErr.key, "k-1");

        const quotaErr = new QuotaError("Too many refs", { statusCode: 400, code: "LIMIT_EXCEEDED", maxAllowed: 6 });
        assert.ok(quotaErr instanceof QuotaError);
        assert.ok(quotaErr instanceof MediaError);
        assert.ok(quotaErr instanceof AppError);
        assert.equal(quotaErr.name, "QuotaError");
        assert.equal(quotaErr.statusCode, 400);
        assert.equal(quotaErr.code, "LIMIT_EXCEEDED");
        assert.equal(quotaErr.errorCode, "LIMIT_EXCEEDED");
        assert.equal(quotaErr.maxAllowed, 6);
    });

    it("hasInFlightMediaByProjectId queries in-flight statuses with limit(1) and propagates errors", async () => {
        const repo = new MediaRepository();
        const filters = [];

        repo.client = () => ({
            from: (table) => {
                assert.equal(table, "media");
                let projectIdVal = null;
                const builder = {
                    select: (cols) => {
                        filters.push(["select", cols]);
                        return builder;
                    },
                    eq: (col, val) => {
                        filters.push(["eq", col, val]);
                        projectIdVal = val;
                        return builder;
                    },
                    in: (col, vals) => {
                        filters.push(["in", col, vals]);
                        return builder;
                    },
                    limit: (n) => {
                        filters.push(["limit", n]);
                        return builder;
                    },
                    then: (resolve) => {
                        if (projectIdVal === "proj-err") {
                            return resolve({ data: null, error: new Error("project check failed") });
                        }
                        if (projectIdVal === "proj-busy") {
                            return resolve({ data: [{ id: "m-busy" }], error: null });
                        }
                        return resolve({ data: [], error: null });
                    },
                };
                return builder;
            },
        });

        assert.equal(await repo.hasInFlightMediaByProjectId(null), false);
        assert.equal(filters.length, 0);

        assert.equal(await repo.hasInFlightMediaByProjectId("proj-busy"), true);
        assert.deepEqual(filters, [
            ["select", "id"],
            ["eq", "project_id", "proj-busy"],
            ["in", "status", [...MEDIA_IN_FLIGHT_STATUSES]],
            ["limit", 1],
        ]);

        assert.equal(await repo.hasInFlightMediaByProjectId("proj-idle"), false);
        await assert.rejects(() => repo.hasInFlightMediaByProjectId("proj-err"), /project check failed/);
    });
});

describe("AssetMediaRepository — Batch Media Status Lookup", () => {
    it("findMediaStatusesByAssetIds works in DB mode and in test memory mode", async () => {
        const dbRepo = new AssetMediaRepository();
        dbRepo.client = () => ({
            from: (table) => {
                assert.equal(table, "asset_media");
                return {
                    select: () => ({
                        in: async (_col, vals) => {
                            if (vals.includes("wf-db-err")) {
                                return { data: null, error: new Error("wf status db error") };
                            }
                            return {
                                data: [
                                    { asset_id: "wf-a", media_id: "m-a1", media: { id: "m-a1", status: "failed", url: null } },
                                    { asset_id: "wf-a", media_id: "m-a1", media: { id: "m-a1", status: "failed", url: null } },
                                    { asset_id: "wf-b", media_id: "m-b1", media: { id: "m-b1", status: "queued", url: null } },
                                ],
                                error: null,
                            };
                        },
                    }),
                };
            },
        });

        const map = await dbRepo.findMediaStatusesByAssetIds(["wf-a", "wf-b", "wf-c"]);
        assert.deepEqual(map.get("wf-a"), [{ id: "m-a1", status: "failed", url: null }]);
        assert.deepEqual(map.get("wf-b"), [{ id: "m-b1", status: "queued", url: null }]);
        assert.deepEqual(map.get("wf-c"), []);
        await assert.rejects(() => dbRepo.findMediaStatusesByAssetIds(["wf-db-err"]), /wf status db error/);

        // Test memory mode (preserve prior global test memory mode state)
        const prevMemoryMode = AssetMediaRepository.useMemoryFallback;
        AssetMediaRepository.enableTestMemoryFallback();
        AssetMediaRepository.clearMemory();
        try {
            const memRepo = new AssetMediaRepository();
            await memRepo.linkMedia({ assetId: "wf-mem-1", mediaId: "m-mem-1", role: "output" });
            await memRepo.linkMedia({ assetId: "wf-mem-1", mediaId: "m-mem-1", role: "detail" });
            AssetMediaRepository.getMemoryStore()[0].status = "processing";

            const memMap = await memRepo.findMediaStatusesByAssetIds(["wf-mem-1", "wf-mem-empty"]);
            assert.deepEqual(memMap.get("wf-mem-1"), [{ id: "m-mem-1", status: "processing", url: null }]);
            assert.deepEqual(memMap.get("wf-mem-empty"), []);
        } finally {
            AssetMediaRepository.clearMemory();
            AssetMediaRepository.useMemoryFallback = prevMemoryMode;
        }
    });
});

describe("Media Deletion Status Predicates, MediaConflictError & deleteMedia Guard", () => {
    it("exports frozen MEDIA_IN_FLIGHT_STATUSES and evaluates in-flight/failed predicates accurately", () => {
        assert.ok(Object.isFrozen(MEDIA_IN_FLIGHT_STATUSES));
        assert.deepEqual(MEDIA_IN_FLIGHT_STATUSES, [
            "processing",
            "pending",
            "queued",
            "uploading",
            "in_progress",
            "starting",
        ]);

        for (const st of MEDIA_IN_FLIGHT_STATUSES) {
            assert.equal(isMediaInFlight(st), true, `expected ${st} to be in-flight`);
            assert.equal(isMediaInFlight(`  ${st.toUpperCase()}  `), true);
            assert.equal(isMediaInFlight({ status: st }), true);
            assert.equal(isMediaFailed(st), false);
        }

        // Terminal, empty, and missing statuses MUST NOT be treated as in-flight (protects minimal test mocks)
        for (const nonFlight of ["success", "completed", "failed", "saved", "", "   ", null, undefined, {}, { id: "m1" }, { status: null }, { status: undefined }]) {
            assert.equal(isMediaInFlight(nonFlight), false, `expected ${JSON.stringify(nonFlight)} not to be in-flight`);
        }

        assert.equal(isMediaFailed("failed"), true);
        assert.equal(isMediaFailed("  FAILED "), true);
        assert.equal(isMediaFailed({ status: "failed" }), true);
        assert.equal(isMediaFailed({ status: "success" }), false);
        assert.equal(isMediaFailed({}), false);
        assert.equal(isMediaFailed(null), false);

        assert.equal(hasInFlightMedia([]), false);
        assert.equal(hasInFlightMedia(null), false);
        assert.equal(hasInFlightMedia([{ status: "failed" }, { status: "success" }]), false);
        assert.equal(hasInFlightMedia([{ status: "failed" }, { status: "processing" }]), true);

        assert.equal(areAllWorkflowMediaFailed([]), false);
        assert.equal(areAllWorkflowMediaFailed(null), false);
        assert.equal(areAllWorkflowMediaFailed([{ status: "failed" }]), true);
        assert.equal(areAllWorkflowMediaFailed([{ status: "failed" }, { status: "FAILED" }]), true);
        assert.equal(areAllWorkflowMediaFailed([{ status: "failed" }, { status: "success" }]), false);
        assert.equal(areAllWorkflowMediaFailed([{ status: "failed" }, {}]), false);
    });

    it("MediaConflictError provides 409 MEDIA_PROCESSING defaults and maps cleanly through handleDeleteMedia", async () => {
        const defaultErr = new MediaConflictError();
        assert.ok(defaultErr instanceof MediaConflictError);
        assert.ok(defaultErr instanceof MediaError);
        assert.ok(defaultErr instanceof AppError);
        assert.equal(defaultErr.statusCode, 409);
        assert.equal(defaultErr.code, "MEDIA_PROCESSING");
        assert.equal(defaultErr.errorCode, "MEDIA_PROCESSING");
        assert.equal(defaultErr.category, "USER_FAULT");
        assert.equal(defaultErr.message, "Cannot delete media while it is still processing");
        assert.equal(defaultErr.safeMessage, "Cannot delete media while it is still processing");

        const customErr = new MediaConflictError("Custom busy message", { context: { mediaId: "m-1" } });
        assert.equal(customErr.statusCode, 409);
        assert.equal(customErr.message, "Custom busy message");
        assert.deepEqual(customErr.context, { mediaId: "m-1" });

        // Verify HTTP controller response mapping via #media/api handleDeleteMedia
        configureMedia({
            assetService: {
                deleteMedia: async () => {
                    throw new MediaConflictError();
                },
            },
        });

        let statusOut = null;
        let jsonOut = null;
        const mockReq = { params: { id: "m-proc" }, user: { id: "user-1" } };
        const mockRes = {
            status(code) {
                statusOut = code;
                return this;
            },
            json(payload) {
                jsonOut = payload;
                return this;
            },
        };

        await handleDeleteMedia(mockReq, mockRes);
        assert.equal(statusOut, 409);
        assert.equal(jsonOut.ok, false);
        assert.equal(jsonOut.errorCode, "MEDIA_PROCESSING");
        assert.equal(jsonOut.error, "Cannot delete media while it is still processing");
    });

    it("deleteMedia tool rejects in-flight media with MediaConflictError and allows failed/terminal/untyped media", async () => {
        const previousRepo = getMediaRepository();
        const deletedCalls = [];
        const records = new Map([
            ["m-processing", { id: "m-processing", status: "processing", url: null }],
            ["m-pending", { id: "m-pending", status: "pending", url: null }],
            ["m-queued", { id: "m-queued", status: "queued", url: null }],
            ["m-failed", { id: "m-failed", status: "failed", url: null }],
            ["m-success", { id: "m-success", status: "success", url: "https://cdn/ok.png" }],
            ["m-minimal", { id: "m-minimal" }],
        ]);

        configureMedia({
            mediaRepo: {
                findById: async (id) => records.get(id) ?? null,
                deleteByIdAndAsset: async (mediaId, assetId) => {
                    deletedCalls.push({ mediaId, assetId });
                },
            },
        });

        try {
            for (const id of ["m-processing", "m-pending", "m-queued"]) {
                await assert.rejects(
                    () => deleteMedia({ mediaId: id, assetId: "wf-1" }),
                    (err) => err instanceof MediaConflictError && err.statusCode === 409 && err.errorCode === "MEDIA_PROCESSING"
                );
            }
            assert.equal(deletedCalls.length, 0, "deleteByIdAndAsset must not be called for in-flight media");

            for (const id of ["m-failed", "m-success", "m-minimal"]) {
                const res = await deleteMedia({ mediaId: id, assetId: "wf-1" });
                assert.deepEqual(res, { deleted: true, mediaId: id });
            }
            assert.deepEqual(
                deletedCalls.map((c) => c.mediaId),
                ["m-failed", "m-success", "m-minimal"]
            );

            // Preserved shared media returns { deleted: false, preserved: true, mediaId, remainingLinks }
            configureMedia({
                mediaRepo: {
                    findById: async () => ({ id: "m-shared", status: "success", url: "https://cdn/shared.png" }),
                    deleteByIdAndAsset: async () => ({ deleted: false, remainingLinks: 1 }),
                },
            });
            const preservedRes = await deleteMedia({ mediaId: "m-shared", assetId: "wf-1" });
            assert.deepEqual(preservedRes, {
                deleted: false,
                preserved: true,
                mediaId: "m-shared",
                remainingLinks: 1,
            });
        } finally {
            configureMedia({ mediaRepo: previousRepo });
        }
    });

    it("isWorkflowReferenceQuotaError recognizes character_media and element_media quota hints while ignoring role CHECK constraints", () => {
        const { isWorkflowReferenceQuotaError } = mediaToolsNamespace;
        assert.equal(isWorkflowReferenceQuotaError({ hint: "character_media_quota_exceeded" }), true);
        assert.equal(isWorkflowReferenceQuotaError({ hint: "element_media_quota_exceeded" }), true);
        assert.equal(isWorkflowReferenceQuotaError({ message: "character_media_role_check violation" }), false);
    });
});
}

// ─── Source: mediaServiceWorkflowMedia.test.js ───
{
describe("MediaService — strict public.media ownership boundary", () => {
  it("persists canonical media rows to public.media and never writes to asset_media", async () => {
    const mediaInserts = [];
    let assetMediaTouched = false;
    const service = new MediaService({
      db: {
        media: {
          createMedia: async (payload) => {
            mediaInserts.push(payload);
            return {
              id: "media-1",
              ...payload,
            };
          },
        },
        assetMedia: {
          linkMedia: async () => {
            assetMediaTouched = true;
            throw new Error("MediaService must not write to asset_media");
          },
        },
      },
    });

    const media = await service.createMedia({
      workflowId: "workflow-1",
      projectId: "project-1",
      stepId: "image_generation",
      url: "https://cdn.example.com/out.png",
      width: 1024,
      height: 1024,
    });

    assert.equal(media.id, "media-1");
    assert.equal(assetMediaTouched, false);
    assert.equal(mediaInserts.length, 1);
    assert.equal("workflow_id" in mediaInserts[0], false);
    assert.equal("workflowId" in mediaInserts[0], false);
  });
});
}

// ─── Source: mediaRatioAndDimensionPreservationBoundary.test.js ───
{
describe("D2.6 — Media Ratio & Dimension Preservation Boundary Tests", () => {
  it("TEST 1: resolveMediaMetadata extracts 16:9 from root ratio, root aspect_ratio, and parameters", () => {
    // 1a. Root ratio
    const fromRootRatio = resolveMediaMetadata({ ratio: "16:9" });
    assert.equal(fromRootRatio.aspect_ratio, "16:9");
    assert.equal(fromRootRatio.width, 1344);
    assert.equal(fromRootRatio.height, 768);

    // 1b. Root aspect_ratio
    const fromRootAspect = resolveMediaMetadata({ aspect_ratio: "16:9" });
    assert.equal(fromRootAspect.aspect_ratio, "16:9");
    assert.equal(fromRootAspect.width, 1344);
    assert.equal(fromRootAspect.height, 768);

    // 1c. Nested in parameters.ratio
    const fromParamsRatio = resolveMediaMetadata({ parameters: { ratio: "16:9" } });
    assert.equal(fromParamsRatio.aspect_ratio, "16:9");
    assert.equal(fromParamsRatio.width, 1344);
    assert.equal(fromParamsRatio.height, 768);

    // 1d. Nested in parameters.aspect_ratio
    const fromParamsAspect = resolveMediaMetadata({ parameters: { aspect_ratio: "16:9" } });
    assert.equal(fromParamsAspect.aspect_ratio, "16:9");
    assert.equal(fromParamsAspect.width, 1344);
    assert.equal(fromParamsAspect.height, 768);

    // 1e. 9:16 portrait
    const portrait = resolveMediaMetadata({ ratio: "9:16" });
    assert.equal(portrait.aspect_ratio, "9:16");
    assert.equal(portrait.width, 768);
    assert.equal(portrait.height, 1344);
  });

  it("TEST 2: calculateAspectRatio accurately snaps common aspect ratios without falling back to 1:1", () => {
    assert.equal(calculateAspectRatio(1920, 1080), "16:9");
    assert.equal(calculateAspectRatio(1280, 720), "16:9");
    assert.equal(calculateAspectRatio(1344, 768), "16:9");
    assert.equal(calculateAspectRatio(720, 1280), "9:16");
    assert.equal(calculateAspectRatio(1080, 1920), "9:16");
    assert.equal(calculateAspectRatio(1024, 1024), "1:1");
    assert.equal(calculateAspectRatio(1200, 800), "3:2");
    assert.equal(calculateAspectRatio(800, 600), "4:3");
  });

  it("TEST 6: SaveMediaNode preserves placeholder dimensions when provider asset lacks width/height", async () => {
    const { SaveMediaNode } = await import("../../../src/systems/workflow-engine/internal/nodes/index.js");
    const { completeMedia } = await import("#media/tools");

    let updatedMedia = null;
    const mockDb = {
      media: {
        findById: async (id) => ({
          id,
          workflow_id: "wf-test-run",
          status: "processing",
          width: 1344,
          height: 768,
        }),
        updateMedia: async (id, fields) => {
          updatedMedia = { id, ...fields };
          return updatedMedia;
        },
      },
    };

    await SaveMediaNode.execute(
      {
        media_id: "placeholder-1",
        asset_url: "https://cdn.example.com/video.mp4",
        metadata: {}, // width and height omitted
      },
      {
        db: mockDb,
        completeMedia,
      }
    );

    assert.ok(updatedMedia, "Expected updateMedia to be called");
    assert.equal(updatedMedia.width, 1344);
    assert.equal(updatedMedia.height, 768);
  });

  it("TEST 7: CharacterMediaService uploadDetailMedia preserves ingested 16:9 dimensions via resolveMediaMetadata", async () => {
    const { CharacterMediaService } = await import("#media/tools");

    let createdMediaRow = null;
    const mockDb = {
      characters: {
        findByCharacterId: async (id) => ({ id, project_id: "proj-1", user_id: "user-1" }),
      },
      characterMedia: {
        findByCharacter: async () => [],
        attachMedia: async ({ characterId, mediaId, role }) => ({ character_id: characterId, media_id: mediaId, role, is_primary: false }),
      },
      media: {
        createMedia: async (m) => {
          createdMediaRow = m;
          return { id: "media-detail-1", ...m };
        },
      },
    };

    const mockUploadService = {
      upload: async () => ({
        uploaded: [{
          url: "https://storage.example.com/character-16-9.png",
          width: 1344,
          height: 768,
          ratio: "16:9",
          storageKey: "user-1/character-details/detail.png",
        }],
      }),
      discard: async () => ({}),
    };

    const service = new CharacterMediaService({
      db: mockDb,
      storageService: {},
      mediaUploadService: mockUploadService,
      assertOwns: async () => ({ id: "char-123", project_id: "proj-1", user_id: "user-1" }),
    });

    const res = await service.uploadDetailMedia({
      characterId: "char-123",
      imageUrl: "https://example.com/input.png",
      userId: "user-1",
    });

    assert.ok(res.ok);
    assert.equal(createdMediaRow.width, 1344);
    assert.equal(createdMediaRow.height, 768);
  });

  it("TEST 8: ElementMediaService createMedia preserves ingested non-1024 dimensions", async () => {
    const { ElementMediaService } = await import("#media/tools");

    let createdMediaRow = null;
    const mockDb = {
      elements: {
        resolveRecord: async (id) => ({ id, workflow_id: null, project_id: "proj-1", user_id: "user-1" }),
        update: async () => {},
      },
      elementMedia: {
        findByElement: async () => [],
        attachMedia: async ({ elementId, mediaId, role }) => ({ element_id: elementId, media_id: mediaId, role, is_primary: true }),
      },
      media: {
        createMedia: async (m) => {
          createdMediaRow = m;
          return { id: "elem-media-1", ...m };
        },
      },
    };

    const mockUploadService = {
      upload: async ({ files }) => {
        const file = files[0];
        return {
          uploaded: [{
            url: file.url,
            width: file.width,
            height: file.height,
            format: "PNG",
            storageKey: "user-1/element-references/ref.png",
          }],
        };
      },
    };

    const service = new ElementMediaService({
      db: mockDb,
      storageService: {},
      mediaUploadService: mockUploadService,
      assertOwns: async () => ({ id: "a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d", project_id: "proj-1", user_id: "user-1" }),
    });

    await service.addReferenceMedia({
      elementId: "a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d",
      projectId: "proj-1",
      userId: "user-1",
      source: {
        url: "https://example.com/ref.png",
        width: 1344,
        height: 768,
      },
    });

    assert.ok(createdMediaRow, "Expected media row to be created");
    assert.equal(createdMediaRow.width, 1344);
    assert.equal(createdMediaRow.height, 768);
  });
});
}

// ─── Source: v1MediaApiAndOrphanDelete.test.js ───
{
const TEST_PNG_1X1 = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
    0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
    0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
]);

describe("Ticket #36 (T4) — Pure /v1/media Service, Repository, DTO, Orphan Delete & Controller", () => {
    it("toV1MediaDto maps image, video, and audio rows cleanly with zero legacy or camelCase keys", () => {
        const imgDto = toV1MediaDto({
            id: "11111111-1111-4111-8111-111111111111",
            project_id: "22222222-2222-4222-8222-222222222222",
            step_id: "UPLOAD",
            workflow_id: "legacy-wf",
            file_url: "legacy-file-url",
            url: "https://cdn.example.com/u1/uploads/pic.webp",
            status: "success",
            media_type: "image",
            mime_type: "image/webp",
            file_size: 248192,
            metadata: { width: 1920, height: 1080 },
            error_message: null,
            create_time: "2026-12-17T10:00:00.000Z",
        });

        assert.deepEqual(imgDto, {
            id: "11111111-1111-4111-8111-111111111111",
            project_id: "22222222-2222-4222-8222-222222222222",
            url: "https://cdn.example.com/u1/uploads/pic.webp",
            status: "success",
            media_type: "image",
            mime_type: "image/webp",
            file_size: 248192,
            width: 1920,
            height: 1080,
            aspect_ratio: "16:9",
            error_message: null,
            metadata: {
                duration_ms: null,
                fps: null,
                has_audio: null,
                codec: null,
                thumbnail_url: null,
            },
            created_at: "2026-12-17T10:00:00.000Z",
        });
        for (const forbidden of ["step_id", "stepId", "workflow_id", "file_url", "projectId", "createTime", "errorMessage"]) {
            assert.equal(forbidden in imgDto, false, `toV1MediaDto must not expose ${forbidden}`);
        }

        const audioDto = toV1MediaDto({
            id: "33333333-3333-4333-8333-333333333333",
            project_id: "22222222-2222-4222-8222-222222222222",
            url: "https://cdn.example.com/u1/audio/clip.wav",
            status: "success",
            media_type: "audio",
            mime_type: "audio/wav",
            file_size: 48000,
            metadata: { duration_ms: 4200, has_audio: true, codec: "pcm" },
            create_time: "2026-12-17T11:00:00.000Z",
        });
        assert.equal(audioDto.width, null);
        assert.equal(audioDto.height, null);
        assert.equal(audioDto.aspect_ratio, null);
        assert.deepEqual(audioDto.metadata, {
            duration_ms: 4200,
            fps: null,
            has_audio: true,
            codec: "pcm",
            thumbnail_url: null,
        });
    });

    it("MediaRepository.createMedia persists user_id and listPaginated builds keyset query + nextCursor", async () => {
        const insertedPayloads = [];
        const queryOps = [];
        const id1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
        const id2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
        const id3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
        const projId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";

        const repo = new MediaRepository({
            from(table) {
                assert.equal(table, "media");
                const builder = {
                    insert(payload) {
                        insertedPayloads.push(payload);
                        return {
                            select: () => ({
                                single: async () => ({ data: { id: id1, ...payload }, error: null }),
                            }),
                        };
                    },
                    select(cols) {
                        queryOps.push(["select", cols]);
                        return builder;
                    },
                    eq(col, val) {
                        queryOps.push(["eq", col, val]);
                        return builder;
                    },
                    or(expr) {
                        queryOps.push(["or", expr]);
                        return builder;
                    },
                    order(col, opts) {
                        queryOps.push(["order", col, opts]);
                        return builder;
                    },
                    limit(n) {
                        queryOps.push(["limit", n]);
                        return builder;
                    },
                    then(resolve) {
                        return resolve({
                            data: [
                                { id: id1, user_id: "user-1", project_id: projId, media_type: "image", status: "success", create_time: "2026-12-17T12:03:00.000Z", metadata: { width: 512, height: 512 } },
                                { id: id2, user_id: "user-1", project_id: projId, media_type: "image", status: "success", create_time: "2026-12-17T12:02:00.000Z", metadata: { width: 512, height: 512 } },
                                { id: id3, user_id: "user-1", project_id: projId, media_type: "image", status: "success", create_time: "2026-12-17T12:01:00.000Z", metadata: { width: 512, height: 512 } },
                            ],
                            error: null,
                        });
                    },
                };
                return builder;
            },
        });

        const created = await repo.createMedia({
            userId: "user-1",
            project_id: projId,
            step_id: "UPLOAD",
            url: "https://cdn.example.com/u1/img.png",
        });
        assert.equal(insertedPayloads[0].user_id, "user-1");
        assert.equal(created.user_id, "user-1");

        const cursorInput = encodeCursor({ v: 1, t: "2026-12-17T12:04:00.000Z", id: id1 });
        const decoded = decodeCursor(cursorInput, { mode: "timestamp" });
        const page = await repo.listPaginated({
            userId: "user-1",
            projectId: projId,
            mediaType: "image",
            status: "success",
            limit: 2,
            decodedCursor: decoded,
        });

        assert.equal(page.items.length, 2);
        assert.equal(page.hasMore, true);
        assert.ok(page.nextCursor);
        assert.deepEqual(decodeCursor(page.nextCursor, { mode: "timestamp" }), {
            v: 1,
            t: "2026-12-17T12:02:00.000Z",
            id: id2,
        });
        assert.deepEqual(queryOps, [
            ["select", "*"],
            ["eq", "user_id", "user-1"],
            ["eq", "project_id", projId],
            ["eq", "media_type", "image"],
            ["eq", "status", "success"],
            ["or", `create_time.lt.2026-12-17T12:04:00.000Z,and(create_time.eq.2026-12-17T12:04:00.000Z,id.lt.${id1})`],
            ["order", "create_time", { ascending: false }],
            ["order", "id", { ascending: false }],
            ["limit", 3],
        ]);
    });

    it("MediaService.uploadMedia creates ONLY public.media (zero Asset container), resolves default project via IoC, and discards storage on DB failure", async () => {
        const defaultProjId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
        const createdMediaPayloads = [];
        const discardedKeys = [];
        const resolverCalls = [];
        let assetTouched = false;

        const forbidAssetsProxy = new Proxy({}, {
            get() {
                assetTouched = true;
                throw new Error("Pure MediaService.uploadMedia must NOT create Asset containers");
            },
        });

        const mediaRepo = {
            async createMedia(payload) {
                createdMediaPayloads.push(payload);
                if (payload.url.includes("fail-db")) {
                    throw new Error("DB insert exploded");
                }
                return {
                    id: "11111111-1111-4111-8111-111111111111",
                    ...payload,
                    create_time: "2026-12-17T12:00:00.000Z",
                };
            },
        };

        const mediaUploadService = {
            async upload({ files, policy, maxFiles, userId }) {
                assert.equal(files.length, 1);
                assert.equal(maxFiles, 1);
                assert.equal(userId, "user-1");
                assert.equal(policy.maxFilesPerRequest, 1);
                const isFail = files[0] === "https://example.com/fail-db.png";
                return {
                    uploaded: [{
                        url: isFail ? "https://cdn.example.com/fail-db.webp" : "https://cdn.example.com/ok.webp",
                        storageKey: isFail ? "user-1/uploads/fail-db.webp" : "user-1/uploads/ok.webp",
                        mimeType: "image/webp",
                        size: 5432,
                        type: "image",
                        width: 1024,
                        height: 768,
                        ratio: "4:3",
                    }],
                };
            },
            async discard(keys) {
                discardedKeys.push(...keys);
            },
        };

        const service = new MediaService({
            db: { media: mediaRepo, assets: forbidAssetsProxy, assetMedia: forbidAssetsProxy },
            mediaUploadService,
            resolveProjectId: async ({ userId, projectId }) => {
                resolverCalls.push({ userId, projectId });
                return defaultProjId;
            },
        });

        const dto = await service.uploadMedia({
            source: { buffer: TEST_PNG_1X1, originalname: "pic.png", mimetype: "image/png" },
            userId: "user-1",
            projectId: null,
        });

        assert.equal(assetTouched, false);
        assert.deepEqual(resolverCalls, [{ userId: "user-1", projectId: null }]);
        assert.equal(createdMediaPayloads[0].user_id, "user-1");
        assert.equal(createdMediaPayloads[0].project_id, defaultProjId);
        assert.equal(createdMediaPayloads[0].step_id, "UPLOAD");
        assert.equal(createdMediaPayloads[0].status, "success");
        assert.equal(dto.project_id, defaultProjId);
        assert.equal(dto.aspect_ratio, "4:3");
        assert.equal(dto.file_size, 5432);
        assert.equal("step_id" in dto, false);

        // Compensating discard on DB failure
        await assert.rejects(
            () => service.uploadMedia({ source: "https://example.com/fail-db.png", userId: "user-1" }),
            /DB insert exploded/
        );
        assert.deepEqual(discardedKeys, ["user-1/uploads/fail-db.webp"]);
    });

    it("MediaService.deleteOrphanMedia enforces 404 ownership, 409 media_processing, 409 media_in_use, and deletes storage when orphan", async () => {
        const deletedStoragePaths = [];
        const records = new Map([
            ["m-proc", { id: "m-proc", user_id: "user-1", project_id: "p-1", status: "processing", url: null }],
            ["m-used", { id: "m-used", user_id: "user-1", project_id: "p-1", status: "success", url: "https://cdn.example.com/test-bucket/user-1/uploads/used.webp" }],
            ["m-orphan", { id: "m-orphan", user_id: "user-1", project_id: "p-1", status: "success", url: "https://cdn.example.com/test-bucket/user-1/uploads/orphan.webp" }],
        ]);

        const service = new MediaService({
            mediaRepo: {
                async createMedia() {},
                async findById(id) {
                    return records.get(id) || null;
                },
                async reapIfOrphan(mediaId) {
                    if (mediaId === "m-used") {
                        return { deleted: false, isOrphan: false, remainingLinks: 2, storageUrl: null };
                    }
                    const rec = records.get(mediaId);
                    records.delete(mediaId);
                    return { deleted: true, isOrphan: true, remainingLinks: 0, storageUrl: rec?.url || null };
                },
            },
            storageService: {
                extractStoragePath(url) {
                    return url.replace("https://cdn.example.com/test-bucket/", "");
                },
                async delete(path) {
                    deletedStoragePaths.push(path);
                },
            },
        });

        // 1. Foreign / missing -> 404
        await assert.rejects(
            () => service.deleteOrphanMedia({ mediaId: "m-orphan", userId: "user-other" }),
            (err) => err instanceof MediaNotFoundError && err.statusCode === 404
        );
        await assert.rejects(
            () => service.deleteOrphanMedia({ mediaId: "m-missing", userId: "user-1" }),
            (err) => err instanceof MediaNotFoundError && err.statusCode === 404
        );

        // 2. Processing -> 409 media_processing
        await assert.rejects(
            () => service.deleteOrphanMedia({ mediaId: "m-proc", userId: "user-1" }),
            (err) => err instanceof MediaConflictError && err.statusCode === 409 && err.code === "media_processing"
        );

        // 3. In use across asset_media / character_media / element_media -> 409 media_in_use + remaining_links
        await assert.rejects(
            () => service.deleteOrphanMedia({ mediaId: "m-used", userId: "user-1" }),
            (err) =>
                err instanceof MediaConflictError &&
                err.statusCode === 409 &&
                err.code === "media_in_use" &&
                err.details?.remaining_links === 2
        );
        assert.equal(deletedStoragePaths.length, 0);

        // 4. Orphan -> deletes row & best-effort deletes storage object
        const deleted = await service.deleteOrphanMedia({ mediaId: "m-orphan", userId: "user-1" });
        assert.deepEqual(deleted, { id: "m-orphan", deleted: true });
        assert.deepEqual(deletedStoragePaths, ["user-1/uploads/orphan.webp"]);
        assert.equal(records.has("m-orphan"), false);
    });

    it("MediaService.listOwnedMedia supports default project resolution, explicit ownership, user-wide listing, and cursor pagination", async () => {
        const defaultProj = "11111111-1111-4111-8111-111111111111";
        const customProj = "22222222-2222-4222-8222-222222222222";
        const rows = [
            { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", user_id: "user-1", project_id: defaultProj, media_type: "image", status: "success", url: "https://cdn/1.png", metadata: { width: 100, height: 100 }, create_time: "2026-12-17T12:03:00.000Z" },
            { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", user_id: "user-1", project_id: customProj, media_type: "video", status: "success", url: "https://cdn/2.mp4", metadata: { width: 1280, height: 720 }, create_time: "2026-12-17T12:02:00.000Z" },
            { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3", user_id: "user-1", project_id: defaultProj, media_type: "image", status: "failed", url: null, metadata: { width: 1024, height: 1024 }, create_time: "2026-12-17T12:01:00.000Z" },
        ];

        const mediaRepo = {
            async createMedia() {},
            async listPaginated({ userId, projectId, mediaType, status, limit, decodedCursor }) {
                let filtered = rows.filter((r) => r.user_id === userId);
                if (projectId) filtered = filtered.filter((r) => r.project_id === projectId);
                if (mediaType) filtered = filtered.filter((r) => r.media_type === mediaType);
                if (status) filtered = filtered.filter((r) => r.status === status);
                if (decodedCursor) {
                    filtered = filtered.filter(
                        (r) =>
                            r.create_time < decodedCursor.t ||
                            (r.create_time === decodedCursor.t && r.id < decodedCursor.id)
                    );
                }
                const hasMore = filtered.length > limit;
                const items = hasMore ? filtered.slice(0, limit) : filtered;
                const last = items[items.length - 1];
                return {
                    items,
                    hasMore,
                    nextCursor: hasMore && last ? encodeCursor({ v: 1, t: last.create_time, id: last.id }) : null,
                };
            },
        };

        const service = new MediaService({
            mediaRepo,
            resolveProjectId: async ({ userId, projectId }) => {
                if (projectId === "default" || !projectId) return defaultProj;
                if (projectId === customProj && userId === "user-1") return customProj;
                throw new MediaNotFoundError("Project not found");
            },
        });

        // 1. User-wide page 1 & page 2
        const p1 = await service.listOwnedMedia({ userId: "user-1", limit: 2 });
        assert.equal(p1.data.length, 2);
        assert.equal(p1.meta.has_more, true);
        assert.ok(p1.meta.next_cursor);

        const p2 = await service.listOwnedMedia({ userId: "user-1", limit: 2, cursor: p1.meta.next_cursor });
        assert.equal(p2.data.length, 1);
        assert.equal(p2.meta.has_more, false);
        assert.equal(p2.meta.next_cursor, null);

        // 2. "default" project filter + media_type + status
        const defRes = await service.listOwnedMedia({
            userId: "user-1",
            projectId: "default",
            mediaType: "image",
            status: "success",
        });
        assert.equal(defRes.data.length, 1);
        assert.equal(defRes.data[0].project_id, defaultProj);

        // 3. Invalid cursor / filter throws 400
        await assert.rejects(
            () => service.listOwnedMedia({ userId: "user-1", cursor: "tampered!!!" }),
            (err) => err.statusCode === 400 && err.code === "invalid_cursor"
        );
        await assert.rejects(
            () => service.listOwnedMedia({ userId: "user-1", mediaType: "pdf" }),
            (err) => err.statusCode === 400 && err.code === "invalid_parameter"
        );
    });

    it("mediaController v1 handlers emit { data } / { data, meta }, 201 on create, 200 on get/list/delete, and forward errors to next(err)", async () => {
        const previousMediaService = getMediaService();
        const calls = [];
        const stubService = {
            setResolveProjectId() {},
            async listOwnedMedia(args) {
                calls.push({ fn: "listOwnedMedia", args });
                return { data: [{ id: "m-1" }], meta: { limit: 20, has_more: false, next_cursor: null } };
            },
            async uploadMedia(args) {
                calls.push({ fn: "uploadMedia", args });
                return { id: "m-new", url: "https://cdn/new.webp" };
            },
            async getOwnedMedia(args) {
                calls.push({ fn: "getOwnedMedia", args });
                if (args.mediaId === "m-err") throw new MediaNotFoundError("Media not found");
                return { id: args.mediaId };
            },
            async deleteOrphanMedia(args) {
                calls.push({ fn: "deleteOrphanMedia", args });
                return { id: args.mediaId, deleted: true };
            },
        };
        configureMedia({ mediaService: stubService });

        const invokeCtrl = async (handler, req) => {
            let status = 200;
            let body = null;
            let forwardedErr = null;
            const res = {
                status(code) { status = code; return this; },
                json(payload) { body = payload; return this; },
            };
            await handler(req, res, (err) => { forwardedErr = err; });
            return { status, body, forwardedErr };
        };

        try {
            const listRes = await invokeCtrl(v1ListMedia, {
                user: { id: "user-1" },
                query: { project_id: "default", media_type: "image", limit: "10" },
            });
            assert.equal(listRes.status, 200);
            assert.deepEqual(listRes.body, {
                data: [{ id: "m-1" }],
                meta: { limit: 20, has_more: false, next_cursor: null },
            });

            const createJsonRes = await invokeCtrl(v1CreateMedia, {
                user: { id: "user-1" },
                body: { source_url: "https://example.com/a.png", project_id: "default" },
            });
            assert.equal(createJsonRes.status, 201);
            assert.deepEqual(createJsonRes.body, { data: { id: "m-new", url: "https://cdn/new.webp" } });

            const createFileRes = await invokeCtrl(v1CreateMedia, {
                user: { id: "user-1" },
                file: { buffer: TEST_PNG_1X1, originalname: "a.png", mimetype: "image/png" },
                body: {},
            });
            assert.equal(createFileRes.status, 201);

            const invalidCreateRes = await invokeCtrl(v1CreateMedia, {
                user: { id: "user-1" },
                body: {},
            });
            assert.equal(invalidCreateRes.forwardedErr.statusCode, 400);

            const getRes = await invokeCtrl(v1GetMedia, {
                user: { id: "user-1" },
                params: { id: "m-1" },
            });
            assert.equal(getRes.status, 200);
            assert.deepEqual(getRes.body, { data: { id: "m-1" } });

            const errGetRes = await invokeCtrl(v1GetMedia, {
                user: { id: "user-1" },
                params: { id: "m-err" },
            });
            assert.equal(errGetRes.forwardedErr.statusCode, 404);

            const delRes = await invokeCtrl(v1DeleteMedia, {
                user: { id: "user-1" },
                params: { id: "m-1" },
            });
            assert.equal(delRes.status, 200);
            assert.deepEqual(delRes.body, { data: { id: "m-1", deleted: true } });
        } finally {
            configureMedia({ mediaService: previousMediaService });
        }
    });
});
}
after(() => {
  setTimeout(() => process.exit(0), 100);
});
