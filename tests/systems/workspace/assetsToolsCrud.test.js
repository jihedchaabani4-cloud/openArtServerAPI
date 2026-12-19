import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import {
    configureWorkspace,
    createAsset,
    getAssetById,
    listProjectAssets,
    updateAsset,
    deleteAsset,
    setAssetPrimaryMedia,
    AssetService,
    AssetRepository,
    MediaError,
    MediaValidationError,
    MediaConflictError,
    MediaNotFoundError,
} from "#workspace/tools";
import { toV1AssetDto, toV1AssetVersionDto } from "../../../src/systems/workspace/internal/assets/tools.js";
import * as assetsController from "../../../src/systems/workspace/internal/assets/controllers/assetsController.js";
import { encodeCursor, decodeCursor } from "#shared";
import { createFolderQueryPort } from "#workspace/tools";
import { configureOwnershipResolvers } from "#identity/tools";
import { createOwnershipResolvers } from "../../../src/container.js";

function createInMemoryAssetStore({ projects = [], folders = [], assets = [], media = [], assetMedia = [] } = {}) {
    const projectMap = new Map(projects.map((p) => [p.id, { ...p }]));
    const folderMap = new Map(folders.map((f) => [f.id, { ...f }]));
    const assetMap = new Map(assets.map((a) => [a.id, { ...a }]));
    const mediaMap = new Map(media.map((m) => [m.id, { ...m }]));
    const linkList = assetMedia.map((l) => ({ ...l }));
    let seq = 1;

    const projectRepo = {
        async findByUser(userId, projectId) {
            const p = projectMap.get(projectId);
            return p && p.user_id === userId ? [p] : [];
        },
        async findById(projectId) {
            return projectMap.get(projectId) || null;
        },
    };

    const assetRepo = {
        createdPayloads: [],
        async createAsset(data) {
            this.createdPayloads.push(data);
            const id = data.id || `asset-gen-${seq++}`;
            const row = {
                id,
                project_id: data.project_id || null,
                user_id: data.user_id || null,
                folder_id: data.folder_id ?? null,
                display_name: data.display_name || "Untitled Asset",
                source_type: data.source_type || "upload",
                source_asset_id: data.source_asset_id ?? null,
                favorited: false,
                metadata: data.metadata && typeof data.metadata === "object" ? { ...data.metadata } : {},
                create_time: "2026-12-09T12:00:00.000Z",
                deleted_at: null,
            };
            assetMap.set(id, row);
            return { ...row };
        },
        async findById(id) {
            const row = assetMap.get(id);
            return row ? { ...row } : null;
        },
        async findByProject(projectId) {
            return [...assetMap.values()]
                .filter((a) => a.project_id === projectId && !a.deleted_at)
                .map((a) => ({ ...a }));
        },
        async findOwnershipByIds(ids = []) {
            return ids
                .map((id) => assetMap.get(id))
                .filter(Boolean)
                .map((a) => ({
                    id: a.id,
                    project: projectMap.get(a.project_id) ? { user_id: projectMap.get(a.project_id).user_id } : null,
                }));
        },
        async findOwnershipById(id) {
            const a = assetMap.get(id);
            if (!a) return null;
            return {
                id: a.id,
                project: projectMap.get(a.project_id) ? { user_id: projectMap.get(a.project_id).user_id } : null,
            };
        },
        async updateFields(id, fields) {
            const existing = assetMap.get(id);
            if (!existing) throw new Error(`Asset ${id} not found`);
            const updated = { ...existing, ...fields };
            assetMap.set(id, updated);
            return { ...updated };
        },
        async updateFolderId(id, folderId) {
            const existing = assetMap.get(id);
            if (!existing) throw new Error(`Asset ${id} not found`);
            const updated = { ...existing, folder_id: folderId };
            assetMap.set(id, updated);
            return { ...updated };
        },
        async deleteById(id) {
            assetMap.delete(id);
        },
    };

    const folderRepo = {
        async findOwnedInProject(folderId, projectId, userId) {
            const f = folderMap.get(folderId);
            if (!f) return null;
            if (f.project_id !== projectId || f.user_id !== userId) return null;
            return { ...f };
        },
    };

    const mediaRepo = {
        async findById(id) {
            const m = mediaMap.get(id);
            return m ? { ...m } : null;
        },
        async findMediaOwnershipRecord(id) {
            const m = mediaMap.get(id);
            if (!m) return null;
            return {
                id: m.id,
                project: projectMap.get(m.project_id) ? { user_id: projectMap.get(m.project_id).user_id } : null,
            };
        },
        async reapIfOrphan(mediaId) {
            const remaining = linkList.filter((l) => l.media_id === mediaId).length;
            if (remaining > 0) return { deleted: false, remainingLinks: remaining };
            mediaMap.delete(mediaId);
            return { deleted: true, remainingLinks: 0 };
        },
        async deleteById(id) {
            mediaMap.delete(id);
        },
    };

    const hydrateLink = (link) => {
        const m = mediaMap.get(link.media_id);
        return {
            ...(m || {}),
            ...link,
            id: m?.id || link.media_id,
            media_id: link.media_id,
            asset_id: link.asset_id,
        };
    };

    const assetMediaRepo = {
        bulkCalls: 0,
        singleCalls: 0,
        async findByAsset(assetId) {
            this.singleCalls += 1;
            return linkList
                .filter((l) => l.asset_id === assetId)
                .sort((a, b) => (a.version_number ?? 0) - (b.version_number ?? 0))
                .map(hydrateLink);
        },
        async findByAssetIds(assetIds = []) {
            this.bulkCalls += 1;
            const set = new Set(assetIds);
            return linkList
                .filter((l) => set.has(l.asset_id))
                .sort((a, b) => (a.version_number ?? 0) - (b.version_number ?? 0))
                .map(hydrateLink);
        },
        async findByMedia(mediaId) {
            return linkList.filter((l) => l.media_id === mediaId).map((l) => ({ ...l }));
        },
        async findMediaStatusesByAssetIds(assetIds = []) {
            const map = new Map();
            for (const aid of assetIds) {
                const statuses = linkList
                    .filter((l) => l.asset_id === aid)
                    .map((l) => ({ status: mediaMap.get(l.media_id)?.status || "success" }));
                map.set(aid, statuses);
            }
            return map;
        },
        async setPrimaryMedia({ assetId, mediaId }) {
            for (const link of linkList) {
                if (link.asset_id === assetId) {
                    link.is_primary = link.media_id === mediaId;
                }
            }
            return { asset_id: assetId, media_id: mediaId, is_primary: true };
        },
        async clearPrimaryMedia({ assetId }) {
            for (const link of linkList) {
                if (link.asset_id === assetId) {
                    link.is_primary = false;
                }
            }
        },
        async unlink({ assetId, mediaId }) {
            for (let i = linkList.length - 1; i >= 0; i--) {
                if (linkList[i].asset_id === assetId && linkList[i].media_id === mediaId) {
                    linkList.splice(i, 1);
                }
            }
        },
        async unlinkAndReapOrphan({ assetId, mediaId }) {
            const before = linkList.length;
            await this.unlink({ assetId, mediaId });
            const unlinked = linkList.length < before;
            const remaining = linkList.filter((l) => l.media_id === mediaId).length;
            if (remaining === 0) {
                mediaMap.delete(mediaId);
            }
            return {
                unlinked,
                is_orphan: remaining === 0,
                deleted: remaining === 0,
                remaining_links: remaining,
            };
        },
        async isMediaLinkedToAsset({ assetId, mediaId }) {
            return linkList.some((l) => l.asset_id === assetId && l.media_id === mediaId);
        },
    };

    const db = {
        projects: projectRepo,
        folders: folderRepo,
        assets: assetRepo,
        media: mediaRepo,
        assetMedia: assetMediaRepo,
        characterMedia: { async countLinksForMedia() { return 0; } },
        elementMedia: { async countLinksForMedia() { return 0; } },
    };

    return { db, projectRepo, assetRepo, mediaRepo, assetMediaRepo, assetMap, mediaMap, linkList };
}

describe("System 4 (Media / Assets) — Basic CRUD & Primary-Media Tools", () => {
    let store;

    beforeEach(() => {
        store = createInMemoryAssetStore({
            projects: [
                { id: "proj-1", user_id: "user-1" },
                { id: "proj-2", user_id: "user-2" },
            ],
        });
        configureOwnershipResolvers(createOwnershipResolvers(store.db));
        configureWorkspace({
            db: store.db,
            assetRepository: store.assetRepo,
            assetMediaRepository: store.assetMediaRepo,
            assetService: null,
        });
    });

    after(() => {
        configureWorkspace({
            db: null,
            assetRepository: null,
            assetMediaRepository: null,
            assetService: null,
        });
    });

    describe("1. createAsset", () => {
        it("rejects missing projectId or userId with MediaValidationError", async () => {
            await assert.rejects(
                () => createAsset({ userId: "user-1" }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );

            await assert.rejects(
                () => createAsset({ projectId: "proj-1" }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );

            await assert.rejects(
                () => createAsset({ projectId: "   ", userId: "user-1" }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
        });

        it("fails closed with 404 when userId does not own the target project", async () => {
            await assert.rejects(
                () => createAsset({ projectId: "proj-2", userId: "user-1", displayName: "Stolen" }),
                (err) => err.statusCode === 404
            );
            assert.equal(store.assetRepo.createdPayloads.length, 0);
        });

        it("creates an asset container and returns a normalized Asset DTO", async () => {
            const dto = await createAsset({
                projectId: "proj-1",
                userId: "user-1",
                displayName: "Hero Shot",
                sourceType: "generation",
                folderId: "folder-9",
                sourceAssetId: "asset-parent-1",
                metadata: { model: "flux-pro" },
            });

            assert.equal(dto.projectId, "proj-1");
            assert.equal(dto.userId, "user-1");
            assert.equal(dto.name, "Hero Shot");
            assert.equal(dto.sourceType, "generation");
            assert.equal(dto.folderId, "folder-9");
            assert.equal(dto.sourceAssetId, "asset-parent-1");
            assert.deepEqual(dto.metadata, { model: "flux-pro" });
            assert.equal(dto.primaryMediaId, null);
            assert.equal(dto.favorited, false);
            assert.ok(dto.id);
        });

        it("supports explicit assetRepository override and default sourceType='upload'", async () => {
            const customCalls = [];
            const customRepo = {
                async createAsset(payload) {
                    customCalls.push(payload);
                    return {
                        id: "asset-custom-1",
                        project_id: payload.project_id,
                        user_id: payload.user_id,
                        display_name: "Untitled Asset",
                        source_type: payload.source_type,
                        folder_id: null,
                        favorited: false,
                        metadata: {},
                        create_time: "2026-12-09T12:00:00.000Z",
                    };
                },
            };

            const dto = await createAsset({
                projectId: "proj-1",
                userId: "user-1",
                assetRepository: customRepo,
            });

            assert.equal(dto.id, "asset-custom-1");
            assert.equal(dto.sourceType, "upload");
            assert.equal(dto.name, "Untitled Asset");
            assert.equal(customCalls.length, 1);
            assert.equal(customCalls[0].source_type, "upload");
        });
    });

    describe("2. getAssetById", () => {
        it("rejects missing or blank assetId with MediaValidationError", async () => {
            await assert.rejects(
                () => getAssetById({}),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
            await assert.rejects(
                () => getAssetById({ assetId: "   " }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
        });

        it("returns null when asset does not exist and userId is omitted", async () => {
            const result = await getAssetById({ assetId: "asset-missing" });
            assert.equal(result, null);
        });

        it("enforces fail-closed ownership via assertOwns('asset', ...) when userId is provided", async () => {
            store = createInMemoryAssetStore({
                projects: [
                    { id: "proj-1", user_id: "user-1" },
                    { id: "proj-2", user_id: "user-2" },
                ],
                assets: [
                    {
                        id: "asset-foreign",
                        project_id: "proj-2",
                        user_id: "user-2",
                        display_name: "Secret",
                        source_type: "generation",
                    },
                ],
            });
            configureOwnershipResolvers(createOwnershipResolvers(store.db));
            configureWorkspace({ db: store.db, assetRepository: store.assetRepo, assetMediaRepository: store.assetMediaRepo });

            await assert.rejects(
                () => getAssetById({ assetId: "asset-foreign", userId: "user-1" }),
                (err) => err.statusCode === 404
            );
            await assert.rejects(
                () => getAssetById({ assetId: "asset-nonexistent", userId: "user-1" }),
                (err) => err.statusCode === 404
            );
        });

        it("returns hydrated Asset DTO with versioned media[], primary_media_id, and primary_media_url", async () => {
            store = createInMemoryAssetStore({
                projects: [{ id: "proj-1", user_id: "user-1" }],
                assets: [
                    {
                        id: "asset-1",
                        project_id: "proj-1",
                        user_id: "user-1",
                        folder_id: "folder-1",
                        display_name: "Cyberpunk City",
                        source_type: "generation",
                        favorited: true,
                        metadata: { seed: 42 },
                        create_time: "2026-12-09T10:00:00.000Z",
                    },
                ],
                media: [
                    {
                        id: "media-v1",
                        project_id: "proj-1",
                        url: "https://cdn.example.com/v1.png",
                        status: "success",
                        width: 1024,
                        height: 1024,
                        media_type: "image",
                        mime_type: "image/png",
                    },
                    {
                        id: "media-v2",
                        project_id: "proj-1",
                        url: "https://cdn.example.com/v2.png",
                        status: "success",
                        width: 2048,
                        height: 2048,
                        media_type: "image",
                        mime_type: "image/png",
                    },
                ],
                assetMedia: [
                    {
                        asset_id: "asset-1",
                        media_id: "media-v1",
                        version_number: 1,
                        parent_media_id: null,
                        role: "output",
                        is_primary: false,
                        created_at: "2026-12-09T10:00:01.000Z",
                    },
                    {
                        asset_id: "asset-1",
                        media_id: "media-v2",
                        version_number: 2,
                        parent_media_id: "media-v1",
                        role: "edit",
                        is_primary: true,
                        created_at: "2026-12-09T10:05:00.000Z",
                    },
                ],
            });
            configureOwnershipResolvers(createOwnershipResolvers(store.db));
            configureWorkspace({ db: store.db, assetRepository: store.assetRepo, assetMediaRepository: store.assetMediaRepo });

            const dto = await getAssetById({ assetId: "asset-1", userId: "user-1" });

            assert.equal(dto.id, "asset-1");
            assert.equal(dto.projectId, "proj-1");
            assert.equal(dto.userId, "user-1");
            assert.equal(dto.folderId, "folder-1");
            assert.equal(dto.name, "Cyberpunk City");
            assert.equal(dto.sourceType, "generation");
            assert.equal(dto.favorited, true);
            assert.deepEqual(dto.metadata, { seed: 42 });
            assert.equal(dto.primary_media_id, "media-v2");
            assert.equal(dto.primaryMediaId, "media-v2");
            assert.equal(dto.primary_media_url, "https://cdn.example.com/v2.png");
            assert.equal(dto.media.length, 2);
            assert.equal(dto.media[0].media_id, "media-v1");
            assert.equal(dto.media[0].version_number, 1);
            assert.equal(dto.media[0].is_primary, false);
            assert.equal(dto.media[1].media_id, "media-v2");
            assert.equal(dto.media[1].version_number, 2);
            assert.equal(dto.media[1].parent_media_id, "media-v1");
            assert.equal(dto.media[1].is_primary, true);
            assert.equal(dto.media[1].url, "https://cdn.example.com/v2.png");
        });

        it("hydrates unjoined relation rows via mediaRepository and handles assets with no primary media", async () => {
            const unjoinedAssetRepo = {
                async findById(id) {
                    if (id !== "asset-raw") return null;
                    return {
                        id: "asset-raw",
                        project_id: "proj-1",
                        user_id: "user-1",
                        display_name: "Raw Asset",
                        source_type: "upload",
                    };
                },
            };
            const unjoinedAssetMediaRepo = {
                async findByAsset() {
                    return [
                        { asset_id: "asset-raw", media_id: "m-1", role: "original", is_primary: false, version_number: 1 },
                    ];
                },
            };
            const customMediaRepo = {
                async findById(id) {
                    if (id !== "m-1") return null;
                    return { id: "m-1", url: "https://cdn.example.com/raw.png", status: "success", width: 512, height: 512 };
                },
            };

            const dto = await getAssetById({
                assetId: "asset-raw",
                assetRepository: unjoinedAssetRepo,
                assetMediaRepository: unjoinedAssetMediaRepo,
                mediaRepository: customMediaRepo,
            });

            assert.equal(dto.id, "asset-raw");
            assert.equal(dto.primary_media_id, null);
            assert.equal(dto.primaryMediaId, null);
            assert.equal(dto.primary_media_url, null);
            assert.equal(dto.media.length, 1);
            assert.equal(dto.media[0].url, "https://cdn.example.com/raw.png");
            assert.equal(dto.media[0].width, 512);
        });
    });

    describe("3. listProjectAssets", () => {
        it("rejects missing or blank projectId with MediaValidationError", async () => {
            await assert.rejects(
                () => listProjectAssets({}),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
            await assert.rejects(
                () => listProjectAssets({ projectId: "  " }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
        });

        it("enforces fail-closed project ownership when userId is provided", async () => {
            await assert.rejects(
                () => listProjectAssets({ projectId: "proj-2", userId: "user-1" }),
                (err) => err.statusCode === 404
            );
        });

        it("lists active hydrated project assets using bulk findByAssetIds and excludes trashed rows", async () => {
            store = createInMemoryAssetStore({
                projects: [{ id: "proj-1", user_id: "user-1" }],
                assets: [
                    {
                        id: "asset-a",
                        project_id: "proj-1",
                        user_id: "user-1",
                        folder_id: "folder-1",
                        display_name: "Asset A",
                        source_type: "generation",
                        deleted_at: null,
                    },
                    {
                        id: "asset-b",
                        project_id: "proj-1",
                        user_id: "user-1",
                        folder_id: null,
                        display_name: "Asset B",
                        source_type: "upload",
                        deleted_at: null,
                    },
                    {
                        id: "asset-trashed",
                        project_id: "proj-1",
                        user_id: "user-1",
                        folder_id: null,
                        display_name: "Trashed",
                        source_type: "upload",
                        deleted_at: "2026-12-08T00:00:00.000Z",
                    },
                ],
                media: [
                    { id: "m-a1", project_id: "proj-1", url: "https://cdn.example.com/a1.png", status: "success" },
                    { id: "m-b1", project_id: "proj-1", url: "https://cdn.example.com/b1.png", status: "success" },
                ],
                assetMedia: [
                    { asset_id: "asset-a", media_id: "m-a1", role: "output", is_primary: true, version_number: 1 },
                    { asset_id: "asset-b", media_id: "m-b1", role: "original", is_primary: true, version_number: 1 },
                ],
            });
            configureOwnershipResolvers(createOwnershipResolvers(store.db));
            configureWorkspace({ db: store.db, assetRepository: store.assetRepo, assetMediaRepository: store.assetMediaRepo });

            const result = await listProjectAssets({ projectId: "proj-1", userId: "user-1" });

            assert.equal(result.length, 2);
            assert.deepEqual(result.map((a) => a.id), ["asset-a", "asset-b"]);
            assert.equal(result[0].primary_media_id, "m-a1");
            assert.equal(result[0].primary_media_url, "https://cdn.example.com/a1.png");
            assert.equal(result[0].media.length, 1);
            assert.equal(result[1].primary_media_id, "m-b1");
            assert.equal(result[1].primary_media_url, "https://cdn.example.com/b1.png");
            assert.equal(store.assetMediaRepo.bulkCalls, 1);
            assert.equal(store.assetMediaRepo.singleCalls, 0);
        });

        it("supports limit/offset pagination and folderId filtering (specific folder and null root)", async () => {
            store = createInMemoryAssetStore({
                projects: [{ id: "proj-1", user_id: "user-1" }],
                assets: [
                    { id: "a-1", project_id: "proj-1", user_id: "user-1", folder_id: "f-1", display_name: "One", source_type: "upload" },
                    { id: "a-2", project_id: "proj-1", user_id: "user-1", folder_id: "f-1", display_name: "Two", source_type: "upload" },
                    { id: "a-3", project_id: "proj-1", user_id: "user-1", folder_id: null, display_name: "Root One", source_type: "upload" },
                    { id: "a-4", project_id: "proj-1", user_id: "user-1", folder_id: "f-2", display_name: "Other Folder", source_type: "upload" },
                ],
            });
            configureOwnershipResolvers(createOwnershipResolvers(store.db));
            configureWorkspace({ db: store.db, assetRepository: store.assetRepo, assetMediaRepository: store.assetMediaRepo });

            const paged = await listProjectAssets({ projectId: "proj-1", limit: 2, offset: 1 });
            assert.deepEqual(paged.map((a) => a.id), ["a-2", "a-3"]);

            const inFolder = await listProjectAssets({ projectId: "proj-1", folderId: "f-1" });
            assert.deepEqual(inFolder.map((a) => a.id), ["a-1", "a-2"]);

            const inRoot = await listProjectAssets({ projectId: "proj-1", folderId: null });
            assert.deepEqual(inRoot.map((a) => a.id), ["a-3"]);
        });

        it("falls back to findByAsset when assetMediaRepository lacks findByAssetIds", async () => {
            const repoOnlySingle = {
                async findByAsset(assetId) {
                    if (assetId === "a-1") {
                        return [{ asset_id: "a-1", media_id: "m-1", url: "https://cdn.example.com/1.png", status: "success", is_primary: true }];
                    }
                    return [];
                },
            };
            const customAssetRepo = {
                async findByProject() {
                    return [
                        { id: "a-1", project_id: "proj-1", user_id: "user-1", display_name: "First", source_type: "upload", deleted_at: null },
                    ];
                },
            };

            const list = await listProjectAssets({
                projectId: "proj-1",
                assetRepository: customAssetRepo,
                assetMediaRepository: repoOnlySingle,
            });

            assert.equal(list.length, 1);
            assert.equal(list[0].primary_media_id, "m-1");
            assert.equal(list[0].primary_media_url, "https://cdn.example.com/1.png");
        });
    });

    describe("4. updateAsset", () => {
        function createWiredAssetService(targetStore) {
            return new AssetService({
                db: targetStore.db,
                storageService: { async delete() {} },
                mediaUploadService: { async discard() {} },
            });
        }

        it("rejects missing assetId, userId, or invalid updates with MediaValidationError", async () => {
            await assert.rejects(
                () => updateAsset({ userId: "user-1", updates: { display_name: "X" } }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
            await assert.rejects(
                () => updateAsset({ assetId: "asset-1", updates: { display_name: "X" } }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
            await assert.rejects(
                () => updateAsset({ assetId: "asset-1", userId: "user-1", updates: ["invalid"] }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
        });

        it("throws MediaError (500) when AssetService is not configured", async () => {
            await assert.rejects(
                () => updateAsset({ assetId: "asset-1", userId: "user-1", updates: { display_name: "New" } }),
                (err) => err instanceof MediaError && err.statusCode === 500
            );
        });

        it("delegates cleanly to AssetService.patchAsset({ id, userId, body }) with no req object", async () => {
            const calls = [];
            const fakeService = {
                async patchAsset(params) {
                    calls.push(params);
                    return { asset: { id: params.id, display_name: params.body.display_name } };
                },
            };

            const res = await updateAsset({
                assetId: "asset-1",
                userId: "user-1",
                updates: { display_name: "Renamed" },
                assetService: fakeService,
            });

            assert.equal(calls.length, 1);
            assert.deepEqual(calls[0], {
                id: "asset-1",
                userId: "user-1",
                body: { display_name: "Renamed" },
            });
            assert.equal("req" in calls[0], false);
            assert.equal(res.asset.display_name, "Renamed");
        });

        it("updates metadata via configured real AssetService and enforces ownership + mass-assignment guards", async () => {
            store = createInMemoryAssetStore({
                projects: [
                    { id: "proj-1", user_id: "user-1" },
                    { id: "proj-2", user_id: "user-2" },
                ],
                assets: [
                    {
                        id: "asset-1",
                        project_id: "proj-1",
                        user_id: "user-1",
                        display_name: "Original",
                        favorited: false,
                        source_type: "upload",
                    },
                ],
            });
            const service = createWiredAssetService(store);
            configureWorkspace({ db: store.db, assetService: service });

            const updated = await updateAsset({
                assetId: "asset-1",
                userId: "user-1",
                updates: { display_name: "Updated Name", favorited: true },
            });
            assert.equal(updated.asset.display_name, "Updated Name");
            assert.equal(updated.asset.favorited, true);

            // Foreign user denied with 404
            await assert.rejects(
                () => updateAsset({ assetId: "asset-1", userId: "user-2", updates: { display_name: "Hack" } }),
                (err) => err.statusCode === 404
            );

            // Forbidden mass-assignment keys rejected with 400
            await assert.rejects(
                () => updateAsset({ assetId: "asset-1", userId: "user-1", updates: { projectId: "proj-2" } }),
                (err) => err.statusCode === 400 && err.code === "MASS_ASSIGNMENT_FORBIDDEN"
            );
        });

        it("supports folder-only update, explicit null folder clear, and combined display_name + folder update via real AssetService", async () => {
            const folderA = "11111111-1111-4111-8111-111111111111";
            const folderB = "22222222-2222-4222-8222-222222222222";
            store = createInMemoryAssetStore({
                projects: [{ id: "proj-1", user_id: "user-1" }],
                folders: [
                    { id: folderA, project_id: "proj-1", user_id: "user-1", name: "Shots" },
                    { id: folderB, project_id: "proj-1", user_id: "user-1", name: "Finals" },
                ],
                assets: [
                    {
                        id: "asset-move-1",
                        project_id: "proj-1",
                        user_id: "user-1",
                        folder_id: null,
                        display_name: "Draft Shot",
                        favorited: false,
                        source_type: "generation",
                    },
                ],
            });
            configureOwnershipResolvers(createOwnershipResolvers(store.db));
            const service = createWiredAssetService(store);
            configureWorkspace({ db: store.db, assetService: service });

            // 1. Folder-only update (camelCase folderId)
            const movedToA = await updateAsset({
                assetId: "asset-move-1",
                userId: "user-1",
                updates: { folderId: folderA },
            });
            assert.equal(movedToA.folderId, folderA);
            assert.equal(movedToA.asset.folder_id, folderA);
            assert.equal(store.assetMap.get("asset-move-1").folder_id, folderA);

            // 2. Explicit null folder clear (unfile back to project root)
            const unfiled = await updateAsset({
                assetId: "asset-move-1",
                userId: "user-1",
                updates: { folderId: null },
            });
            assert.equal(unfiled.folderId, null);
            assert.equal(unfiled.asset.folder_id, null);
            assert.equal(store.assetMap.get("asset-move-1").folder_id, null);

            // 3. Combined display_name + snake_case folder_id update
            const combined = await updateAsset({
                assetId: "asset-move-1",
                userId: "user-1",
                updates: { display_name: "Final Hero Shot", favorited: true, folder_id: folderB },
            });
            assert.equal(combined.asset.display_name, "Final Hero Shot");
            assert.equal(combined.asset.favorited, true);
            assert.equal(combined.asset.folder_id, folderB);
            assert.equal(combined.asset.folderId, folderB);
            assert.equal(store.assetMap.get("asset-move-1").display_name, "Final Hero Shot");
            assert.equal(store.assetMap.get("asset-move-1").folder_id, folderB);

            // 4. Explicit snake_case folder_id: null clear
            const unfiledSnake = await updateAsset({
                assetId: "asset-move-1",
                userId: "user-1",
                updates: { folder_id: null },
            });
            assert.equal(unfiledSnake.folderId, null);
            assert.equal(store.assetMap.get("asset-move-1").folder_id, null);

            // 5. Combined folderId + forbidden projectId fails closed without moving folder
            await assert.rejects(
                () =>
                    updateAsset({
                        assetId: "asset-move-1",
                        userId: "user-1",
                        updates: { folderId: folderA, projectId: "proj-evil" },
                    }),
                (err) => err.statusCode === 400 && err.code === "MASS_ASSIGNMENT_FORBIDDEN"
            );
            assert.equal(store.assetMap.get("asset-move-1").folder_id, null);
        });
    });

    describe("5. deleteAsset", () => {
        function createWiredAssetService(targetStore) {
            return new AssetService({
                db: targetStore.db,
                storageService: { async delete() {} },
                mediaUploadService: { async discard() {} },
            });
        }

        it("rejects missing assetId or userId with MediaValidationError", async () => {
            await assert.rejects(
                () => deleteAsset({ userId: "user-1" }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
            await assert.rejects(
                () => deleteAsset({ assetId: "asset-1" }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
        });

        it("throws MediaError (500) when AssetService is not configured", async () => {
            await assert.rejects(
                () => deleteAsset({ assetId: "asset-1", userId: "user-1" }),
                (err) => err instanceof MediaError && err.statusCode === 500
            );
        });

        it("delegates cleanly to AssetService.deleteAsset({ assetId, userId }) with no req object", async () => {
            const calls = [];
            const fakeService = {
                async deleteAsset(params) {
                    calls.push(params);
                    return { assetId: params.assetId, unlinkedMediaCount: 1, deletedOrphanCount: 1 };
                },
            };

            const res = await deleteAsset({
                assetId: "asset-del-1",
                userId: "user-1",
                assetService: fakeService,
            });

            assert.equal(calls.length, 1);
            assert.deepEqual(calls[0], { assetId: "asset-del-1", userId: "user-1" });
            assert.equal("req" in calls[0], false);
            assert.equal(res.assetId, "asset-del-1");
        });

        it("enforces in-flight media protection, ownership, and orphan reaping via real AssetService", async () => {
            store = createInMemoryAssetStore({
                projects: [{ id: "proj-1", user_id: "user-1" }],
                assets: [
                    { id: "asset-busy", project_id: "proj-1", user_id: "user-1", display_name: "Busy", source_type: "generation" },
                    { id: "asset-ready", project_id: "proj-1", user_id: "user-1", display_name: "Ready", source_type: "generation" },
                ],
                media: [
                    { id: "m-busy", project_id: "proj-1", url: null, status: "processing" },
                    { id: "m-done", project_id: "proj-1", url: "https://cdn.example.com/done.png", status: "success" },
                ],
                assetMedia: [
                    { asset_id: "asset-busy", media_id: "m-busy", role: "output", is_primary: true, version_number: 1 },
                    { asset_id: "asset-ready", media_id: "m-done", role: "output", is_primary: true, version_number: 1 },
                ],
            });
            const service = createWiredAssetService(store);
            configureWorkspace({
                db: store.db,
                assetRepository: store.assetRepo,
                assetMediaRepository: store.assetMediaRepo,
                assetService: service,
            });

            // Foreign user denied with 404
            await assert.rejects(
                () => deleteAsset({ assetId: "asset-ready", userId: "user-2" }),
                (err) => err.statusCode === 404
            );

            // In-flight media blocks delete with 409 MediaConflictError
            await assert.rejects(
                () => deleteAsset({ assetId: "asset-busy", userId: "user-1" }),
                (err) => err instanceof MediaConflictError && err.statusCode === 409
            );

            // Completed asset deletes cleanly and reaps orphan media
            const deleted = await deleteAsset({ assetId: "asset-ready", userId: "user-1" });
            assert.equal(deleted.assetId, "asset-ready");
            assert.equal(deleted.unlinkedMediaCount, 1);
            assert.equal(deleted.deletedOrphanCount, 1);
            assert.equal(await getAssetById({ assetId: "asset-ready" }), null);
        });
    });

    describe("6. setAssetPrimaryMedia", () => {
        function createWiredAssetService(targetStore) {
            return new AssetService({
                db: targetStore.db,
                storageService: { async delete() {} },
                mediaUploadService: { async discard() {} },
            });
        }

        it("rejects missing assetId, mediaId, or userId with MediaValidationError", async () => {
            await assert.rejects(
                () => setAssetPrimaryMedia({ mediaId: "m-1", userId: "user-1" }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
            await assert.rejects(
                () => setAssetPrimaryMedia({ assetId: "asset-1", userId: "user-1" }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
            await assert.rejects(
                () => setAssetPrimaryMedia({ assetId: "asset-1", mediaId: "m-1" }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
            await assert.rejects(
                () => setAssetPrimaryMedia({ assetId: "asset-1", mediaId: null, userId: "user-1" }),
                (err) => err instanceof MediaValidationError && err.statusCode === 400
            );
        });

        it("throws MediaError (500) when AssetService is not configured", async () => {
            await assert.rejects(
                () => setAssetPrimaryMedia({ assetId: "asset-1", mediaId: "m-1", userId: "user-1" }),
                (err) => err instanceof MediaError && err.statusCode === 500
            );
        });

        it("delegates cleanly to AssetService.setPrimaryMedia({ assetId, mediaId, userId }) with no req object", async () => {
            const calls = [];
            const fakeService = {
                async setPrimaryMedia(params) {
                    calls.push(params);
                    return { asset_id: params.assetId, primary_media_id: params.mediaId, is_primary: true };
                },
            };

            const res = await setAssetPrimaryMedia({
                assetId: "asset-1",
                mediaId: "m-2",
                userId: "user-1",
                assetService: fakeService,
            });

            assert.equal(calls.length, 1);
            assert.deepEqual(calls[0], { assetId: "asset-1", mediaId: "m-2", userId: "user-1" });
            assert.equal("req" in calls[0], false);
            assert.equal(res.primary_media_id, "m-2");
        });

        it("pins historical version as primary via real AssetService, enforces ownership, and reflects in getAssetById", async () => {
            store = createInMemoryAssetStore({
                projects: [{ id: "proj-1", user_id: "user-1" }],
                assets: [
                    { id: "asset-1", project_id: "proj-1", user_id: "user-1", display_name: "Versioned", source_type: "generation" },
                ],
                media: [
                    { id: "media-v1", project_id: "proj-1", url: "https://cdn.example.com/v1.png", status: "success", media_type: "image" },
                    { id: "media-v2", project_id: "proj-1", url: "https://cdn.example.com/v2.png", status: "success", media_type: "image" },
                ],
                assetMedia: [
                    { asset_id: "asset-1", media_id: "media-v1", version_number: 1, role: "output", is_primary: false },
                    { asset_id: "asset-1", media_id: "media-v2", version_number: 2, parent_media_id: "media-v1", role: "edit", is_primary: true },
                ],
            });
            const service = createWiredAssetService(store);
            configureOwnershipResolvers(createOwnershipResolvers(store.db));
            configureWorkspace({
                db: store.db,
                assetRepository: store.assetRepo,
                assetMediaRepository: store.assetMediaRepo,
                assetService: service,
            });

            // Foreign user denied with 404
            await assert.rejects(
                () => setAssetPrimaryMedia({ assetId: "asset-1", mediaId: "media-v1", userId: "user-2" }),
                (err) => err.statusCode === 404
            );

            // Owner switches primary back from v2 to v1
            const res = await setAssetPrimaryMedia({
                assetId: "asset-1",
                mediaId: "media-v1",
                userId: "user-1",
            });
            assert.equal(res.primary_media_id, "media-v1");
            assert.equal(res.is_primary, true);

            const hydrated = await getAssetById({ assetId: "asset-1", userId: "user-1" });
            assert.equal(hydrated.primary_media_id, "media-v1");
            assert.equal(hydrated.primaryMediaId, "media-v1");
            assert.equal(hydrated.primary_media_url, "https://cdn.example.com/v1.png");
            assert.equal(hydrated.media.find((m) => m.id === "media-v1").is_primary, true);
            assert.equal(hydrated.media.find((m) => m.id === "media-v2").is_primary, false);
        });
    });
});

describe("Ticket #36 (T4) — /v1/assets Repositories, DTOs, Services & v1 Controllers", () => {
    const V1_PNG = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64"
    );

    function createV1AssetHarness({
        projects = [],
        folders = [],
        assets = [],
        media = [],
        assetMedia = [],
        characterMedia = [],
        elementMedia = [],
        uploadShouldFail = false,
        mediaInsertShouldFail = false,
    } = {}) {
        const projectMap = new Map(projects.map((p) => [p.id, { ...p }]));
        const folderMap = new Map(folders.map((f) => [f.id, { ...f }]));
        const assetMap = new Map(assets.map((a) => [a.id, { ...a }]));
        const mediaMap = new Map(media.map((m) => [m.id, { ...m }]));
        const links = assetMedia.map((l) => ({ ...l }));
        const discardedKeys = [];
        const deletedStoragePaths = [];
        let seq = 1;

        const hydrateLink = (l) => {
            const m = mediaMap.get(l.media_id);
            return {
                ...(m || {}),
                ...l,
                id: m?.id || l.media_id,
                media_id: l.media_id,
                asset_id: l.asset_id,
                mediaMetadata: m?.metadata || {},
                linkMetadata: l.metadata || {},
            };
        };

        const db = {
            projects: {
                async findByUser(userId, projectId) {
                    const p = projectMap.get(projectId);
                    return p && p.user_id === userId ? [p] : [];
                },
                async findById(projectId) {
                    return projectMap.get(projectId) || null;
                },
            },
            folders: {
                async findOwned(folderId, userId) {
                    const f = folderMap.get(folderId);
                    return f && f.user_id === userId ? { ...f } : null;
                },
                async findOwnedInProject(folderId, projectId, userId) {
                    const f = folderMap.get(folderId);
                    return f && f.user_id === userId && f.project_id === projectId ? { ...f } : null;
                },
                async listByProject(projectId, userId) {
                    return [...folderMap.values()]
                        .filter((f) => f.project_id === projectId && f.user_id === userId)
                        .map((f) => ({ ...f }));
                },
            },
            assets: {
                async createAsset(data) {
                    const id = data.id || `aaaaaaaa-aaaa-4aaa-8aaa-${String(seq++).padStart(12, "0")}`;
                    const row = {
                        id,
                        project_id: data.project_id,
                        user_id: data.user_id,
                        folder_id: data.folder_id ?? null,
                        display_name: data.display_name || "Untitled Asset",
                        source_type: data.source_type || "upload",
                        source_asset_id: data.source_asset_id ?? null,
                        favorited: false,
                        metadata: data.metadata && typeof data.metadata === "object" ? { ...data.metadata } : {},
                        deleted_at: null,
                        create_time: `2026-12-17T12:0${seq}:00.000Z`,
                    };
                    assetMap.set(id, row);
                    return { ...row };
                },
                async findById(id) {
                    const row = assetMap.get(id);
                    return row ? { ...row } : null;
                },
                async findOwnershipByIds(ids = []) {
                    return ids
                        .map((id) => assetMap.get(id))
                        .filter(Boolean)
                        .map((a) => ({
                            id: a.id,
                            project: projectMap.get(a.project_id) ? { user_id: projectMap.get(a.project_id).user_id } : null,
                        }));
                },
                async findOwnershipById(id) {
                    const a = assetMap.get(id);
                    if (!a) return null;
                    return {
                        id: a.id,
                        project: projectMap.get(a.project_id) ? { user_id: projectMap.get(a.project_id).user_id } : null,
                    };
                },
                async updateFields(id, fields) {
                    const existing = assetMap.get(id);
                    if (!existing) throw new Error(`Asset ${id} not found`);
                    const updated = { ...existing, ...fields };
                    assetMap.set(id, updated);
                    return { ...updated };
                },
                async softDeleteAsset({ assetId, userId }) {
                    const existing = assetMap.get(assetId);
                    if (!existing || existing.user_id !== userId || existing.deleted_at) return null;
                    existing.deleted_at = "2026-12-17T15:00:00.000Z";
                    return { id: existing.id, deleted_at: existing.deleted_at, project_id: existing.project_id, user_id: existing.user_id };
                },
                async deleteById(id) {
                    assetMap.delete(id);
                },
                async listPaginated({ userId, projectId, folderId, folderIds, sourceType, favorited, mediaId, limit, decodedCursor }) {
                    let rows = [...assetMap.values()].filter((a) => a.user_id === userId && !a.deleted_at);
                    if (projectId) rows = rows.filter((a) => a.project_id === projectId);
                    if (Array.isArray(folderIds)) rows = rows.filter((a) => folderIds.includes(a.folder_id));
                    else if (folderId === "none") rows = rows.filter((a) => a.folder_id === null);
                    else if (folderId) rows = rows.filter((a) => a.folder_id === folderId);
                    if (sourceType) rows = rows.filter((a) => a.source_type === sourceType);
                    if (typeof favorited === "boolean") rows = rows.filter((a) => Boolean(a.favorited) === favorited);
                    if (mediaId) {
                        const allowedAssetIds = new Set(links.filter((l) => l.media_id === mediaId).map((l) => l.asset_id));
                        rows = rows.filter((a) => allowedAssetIds.has(a.id));
                    }
                    rows.sort((a, b) => b.create_time.localeCompare(a.create_time) || b.id.localeCompare(a.id));
                    if (decodedCursor) {
                        rows = rows.filter(
                            (r) =>
                                r.create_time < decodedCursor.t ||
                                (r.create_time === decodedCursor.t && r.id < decodedCursor.id)
                        );
                    }
                    const hasMore = rows.length > limit;
                    const items = hasMore ? rows.slice(0, limit) : rows;
                    const last = items[items.length - 1];
                    return {
                        items: items.map((r) => ({ ...r })),
                        hasMore,
                        nextCursor: hasMore && last ? encodeCursor({ v: 1, t: last.create_time, id: last.id }) : null,
                    };
                },
                async listTrashedPaginated({ userId, projectId, limit, decodedCursor }) {
                    let rows = [...assetMap.values()].filter((a) => a.user_id === userId && a.deleted_at !== null);
                    if (projectId) rows = rows.filter((a) => a.project_id === projectId);
                    rows.sort((a, b) => b.deleted_at.localeCompare(a.deleted_at) || b.id.localeCompare(a.id));
                    if (decodedCursor) {
                        rows = rows.filter(
                            (r) =>
                                r.deleted_at < decodedCursor.t ||
                                (r.deleted_at === decodedCursor.t && r.id < decodedCursor.id)
                        );
                    }
                    const hasMore = rows.length > limit;
                    const items = hasMore ? rows.slice(0, limit) : rows;
                    const last = items[items.length - 1];
                    return {
                        items: items.map((r) => ({ ...r })),
                        hasMore,
                        nextCursor: hasMore && last ? encodeCursor({ v: 1, t: last.deleted_at, id: last.id }) : null,
                    };
                },
            },
            media: {
                async createMedia(payload) {
                    if (mediaInsertShouldFail) {
                        throw new Error("DB media insert failed");
                    }
                    const id = payload.id || `bbbbbbbb-bbbb-4bbb-8bbb-${String(seq++).padStart(12, "0")}`;
                    const row = {
                        id,
                        status: "success",
                        create_time: "2026-12-17T12:10:00.000Z",
                        ...payload,
                    };
                    mediaMap.set(id, row);
                    return { ...row };
                },
                async findById(id) {
                    const row = mediaMap.get(id);
                    return row ? { ...row } : null;
                },
                async findMediaOwnershipRecord(id) {
                    const row = mediaMap.get(id);
                    if (!row) return null;
                    return {
                        id: row.id,
                        project: projectMap.get(row.project_id) ? { user_id: projectMap.get(row.project_id).user_id } : null,
                    };
                },
                async updateFields(id, fields) {
                    const existing = mediaMap.get(id);
                    if (!existing) throw new Error(`Media ${id} not found`);
                    const updated = { ...existing, ...fields };
                    mediaMap.set(id, updated);
                    return { ...updated };
                },
                async deleteById(id) {
                    mediaMap.delete(id);
                },
            },
            assetMedia: {
                async findByAsset(assetId) {
                    return links
                        .filter((l) => l.asset_id === assetId)
                        .sort((a, b) => (a.version_number ?? 0) - (b.version_number ?? 0))
                        .map(hydrateLink);
                },
                async findByAssetIds(assetIds = []) {
                    const set = new Set(assetIds);
                    return links
                        .filter((l) => set.has(l.asset_id))
                        .sort((a, b) => (a.version_number ?? 0) - (b.version_number ?? 0))
                        .map(hydrateLink);
                },
                async findVersionsByAsset(assetId) {
                    return this.findByAsset(assetId);
                },
                async findByMedia(mediaId) {
                    return links.filter((l) => l.media_id === mediaId).map((l) => ({ ...l }));
                },
                async findMediaStatusesByAssetIds(assetIds = []) {
                    const map = new Map();
                    for (const aid of assetIds) {
                        map.set(
                            aid,
                            links
                                .filter((l) => l.asset_id === aid)
                                .map((l) => ({ id: l.media_id, status: mediaMap.get(l.media_id)?.status || "success" }))
                        );
                    }
                    return map;
                },
                async isMediaLinkedToAsset({ assetId, mediaId }) {
                    return links.some((l) => l.asset_id === assetId && l.media_id === mediaId);
                },
                async attachVersion({ assetId, mediaId, role = "output", parentMediaId = null, setPrimary = true, metadata = {} }) {
                    const existing = links.find((l) => l.asset_id === assetId && l.media_id === mediaId);
                    if (existing) {
                        return { ...existing, is_existing: true };
                    }
                    if (setPrimary) {
                        for (const l of links) {
                            if (l.asset_id === assetId) l.is_primary = false;
                        }
                    }
                    const nextVersion = links
                        .filter((l) => l.asset_id === assetId)
                        .reduce((max, l) => Math.max(max, l.version_number || 0), 0) + 1;
                    const created = {
                        id: `link-${seq++}`,
                        asset_id: assetId,
                        media_id: mediaId,
                        version_number: nextVersion,
                        parent_media_id: parentMediaId,
                        role,
                        is_primary: Boolean(setPrimary),
                        metadata,
                        created_at: "2026-12-17T12:10:00.000Z",
                    };
                    links.push(created);
                    return { ...created, is_existing: false };
                },
                async setPrimaryMedia({ assetId, mediaId }) {
                    for (const l of links) {
                        if (l.asset_id === assetId) l.is_primary = l.media_id === mediaId;
                    }
                    return { asset_id: assetId, media_id: mediaId, is_primary: true };
                },
                async clearPrimaryMedia({ assetId }) {
                    for (const l of links) {
                        if (l.asset_id === assetId) l.is_primary = false;
                    }
                },
                async unlink({ assetId, mediaId }) {
                    for (let i = links.length - 1; i >= 0; i--) {
                        if (links[i].asset_id === assetId && links[i].media_id === mediaId) {
                            links.splice(i, 1);
                        }
                    }
                },
                async unlinkAndReapOrphan({ assetId, mediaId }) {
                    const idx = links.findIndex((l) => l.asset_id === assetId && l.media_id === mediaId);
                    if (idx === -1) {
                        return { unlinked: false, is_orphan: false, remaining_links: 0, was_primary: false };
                    }
                    const wasPrimary = Boolean(links[idx].is_primary);
                    links.splice(idx, 1);
                    const remaining =
                        links.filter((l) => l.media_id === mediaId).length +
                        characterMedia.filter((c) => c.media_id === mediaId).length +
                        elementMedia.filter((e) => e.media_id === mediaId).length;
                    const storageUrl = remaining === 0 ? (mediaMap.get(mediaId)?.url || null) : null;
                    if (remaining === 0) {
                        mediaMap.delete(mediaId);
                    }
                    return {
                        unlinked: true,
                        is_orphan: remaining === 0,
                        remaining_links: remaining,
                        was_primary: wasPrimary,
                        storage_url: storageUrl,
                    };
                },
            },
            characterMedia: {
                async countLinksForMedia(mediaId) {
                    return characterMedia.filter((c) => c.media_id === mediaId).length;
                },
            },
            elementMedia: {
                async countLinksForMedia(mediaId) {
                    return elementMedia.filter((e) => e.media_id === mediaId).length;
                },
            },
        };

        const storageService = {
            extractStoragePath(url) {
                return url.replace("https://cdn.example.com/bucket/", "");
            },
            async delete(path) {
                deletedStoragePaths.push(path);
            },
            async deleteByUrl(url) {
                deletedStoragePaths.push(url);
            },
        };

        const mediaUploadService = {
            async upload({ userId }) {
                if (uploadShouldFail) throw new Error("Upload failed");
                const fileId = seq++;
                return {
                    uploaded: [{
                        url: `https://cdn.example.com/bucket/${userId}/uploads/file-${fileId}.webp`,
                        storageKey: `${userId}/uploads/file-${fileId}.webp`,
                        mimeType: "image/webp",
                        size: 9876,
                        type: "image",
                        width: 1024,
                        height: 1024,
                        ratio: "1:1",
                        originalName: "uploaded.webp",
                    }],
                };
            },
            async discard(keys) {
                discardedKeys.push(...keys);
            },
        };

        const service = new AssetService({
            db,
            storageService,
            folderService: createFolderQueryPort({ folderRepo: db.folders }),
            mediaUploadService,
            resolveProjectId: async ({ userId, projectId, folderId }) => {
                if (projectId === "default" || (!projectId && !folderId)) {
                    const def = [...projectMap.values()].find((p) => p.user_id === userId && p.is_default);
                    if (def) return def.id;
                }
                if (folderId && !projectId) {
                    const f = folderMap.get(folderId);
                    if (!f || f.user_id !== userId) throw new MediaNotFoundError("Folder not found");
                    return f.project_id;
                }
                const p = projectMap.get(projectId);
                if (!p || p.user_id !== userId) throw new MediaNotFoundError("Project not found");
                return p.id;
            },
        });

        return { db, service, assetMap, mediaMap, links, discardedKeys, deletedStoragePaths };
    }

    it("toV1AssetDto and toV1AssetVersionDto emit 100% snake_case with zero legacy/camelCase mirrors", () => {
        const version = toV1AssetVersionDto(
            {
                asset_id: "asset-1",
                media_id: "media-1",
                version_number: 2,
                parent_media_id: "media-0",
                role: "edit",
                is_primary: true,
                metadata: { edit_label: "upscale" },
                created_at: "2026-12-17T12:05:00.000Z",
            },
            {
                id: "media-1",
                url: "https://cdn.example.com/v2.webp",
                status: "success",
                media_type: "image",
                mime_type: "image/webp",
                metadata: { width: 2048, height: 1024 },
                generation_config: { model: "flux-pro" },
            }
        );

        assert.deepEqual(version, {
            media_id: "media-1",
            version_number: 2,
            parent_media_id: "media-0",
            role: "edit",
            is_primary: true,
            url: "https://cdn.example.com/v2.webp",
            status: "success",
            media_type: "image",
            mime_type: "image/webp",
            width: 2048,
            height: 1024,
            aspect_ratio: "2:1",
            generation_config: { model: "flux-pro" },
            metadata: { edit_label: "upscale" },
            created_at: "2026-12-17T12:05:00.000Z",
        });

        const assetDto = toV1AssetDto(
            {
                id: "asset-1",
                project_id: "proj-1",
                folder_id: null,
                display_name: "Hero",
                source_type: "generation",
                workflow_type: "GENERATION",
                workflow_id: "asset-1",
                source_asset_id: null,
                favorited: true,
                metadata: { tag: "cover" },
                deleted_at: null,
                create_time: "2026-12-17T12:00:00.000Z",
            },
            { includeVersions: true, versions: [version] }
        );

        assert.deepEqual(assetDto, {
            id: "asset-1",
            project_id: "proj-1",
            folder_id: null,
            name: "Hero",
            source_type: "generation",
            source_asset_id: null,
            favorited: true,
            primary_media_id: "media-1",
            primary_media_url: "https://cdn.example.com/v2.webp",
            version_count: 1,
            versions: [version],
            metadata: { tag: "cover" },
            deleted_at: null,
            created_at: "2026-12-17T12:00:00.000Z",
        });

        for (const forbidden of ["workflow_id", "workflow_type", "display_name", "primaryMediaId", "folderId", "is_favorited"]) {
            assert.equal(forbidden in assetDto, false, `toV1AssetDto must not include ${forbidden}`);
        }
    });

    it("AssetRepository.listPaginated and listTrashedPaginated build exact Supabase queries and cursors", async () => {
        const asset1 = "11111111-1111-4111-8111-111111111111";
        const asset2 = "22222222-2222-4222-8222-222222222222";
        const mediaId = "33333333-3333-4333-8333-333333333333";
        const projId = "44444444-4444-4444-8444-444444444444";
        const ops = [];

        const repo = new AssetRepository({
            from(table) {
                ops.push(["from", table]);
                if (table === "asset_media") {
                    return {
                        select: (cols) => ({
                            eq: async (col, val) => {
                                ops.push(["asset_media.eq", col, val]);
                                return { data: [{ asset_id: asset1 }, { asset_id: asset2 }], error: null };
                            },
                        }),
                    };
                }
                const builder = {
                    select(cols) { ops.push(["select", cols]); return builder; },
                    eq(col, val) { ops.push(["eq", col, val]); return builder; },
                    is(col, val) { ops.push(["is", col, val]); return builder; },
                    not(col, op, val) { ops.push(["not", col, op, val]); return builder; },
                    in(col, vals) { ops.push(["in", col, vals]); return builder; },
                    or(expr) { ops.push(["or", expr]); return builder; },
                    order(col, opt) { ops.push(["order", col, opt]); return builder; },
                    limit(n) { ops.push(["limit", n]); return builder; },
                    then(resolve) {
                        const isTrash = ops.some((o) => o[0] === "not" && o[1] === "deleted_at");
                        if (isTrash) {
                            return resolve({
                                data: [
                                    { id: asset1, user_id: "u-1", project_id: projId, display_name: "T1", deleted_at: "2026-12-17T15:02:00.000Z", create_time: "2026-12-17T10:00:00.000Z" },
                                    { id: asset2, user_id: "u-1", project_id: projId, display_name: "T2", deleted_at: "2026-12-17T15:01:00.000Z", create_time: "2026-12-17T09:00:00.000Z" },
                                ],
                                error: null,
                            });
                        }
                        return resolve({
                            data: [
                                { id: asset1, user_id: "u-1", project_id: projId, display_name: "A1", source_type: "generation", favorited: true, create_time: "2026-12-17T12:02:00.000Z" },
                                { id: asset2, user_id: "u-1", project_id: projId, display_name: "A2", source_type: "generation", favorited: true, create_time: "2026-12-17T12:01:00.000Z" },
                            ],
                            error: null,
                        });
                    },
                };
                return builder;
            },
        });

        const activePage = await repo.listPaginated({
            userId: "u-1",
            projectId: projId,
            folderId: "none",
            sourceType: "generation",
            favorited: true,
            mediaId,
            limit: 1,
        });
        assert.equal(activePage.items.length, 1);
        assert.equal(activePage.hasMore, true);
        assert.deepEqual(decodeCursor(activePage.nextCursor, { mode: "timestamp" }), {
            v: 1,
            t: "2026-12-17T12:02:00.000Z",
            id: asset1,
        });
        assert.ok(ops.some((o) => o[0] === "is" && o[1] === "folder_id" && o[2] === null));
        assert.ok(ops.some((o) => o[0] === "in" && o[1] === "id" && o[2].length === 2));

        ops.length = 0;
        const trashedPage = await repo.listTrashedPaginated({
            userId: "u-1",
            projectId: projId,
            limit: 1,
        });
        assert.equal(trashedPage.items.length, 1);
        assert.equal(trashedPage.hasMore, true);
        assert.deepEqual(decodeCursor(trashedPage.nextCursor, { mode: "timestamp" }), {
            v: 1,
            t: "2026-12-17T15:02:00.000Z",
            id: asset1,
        });
        assert.ok(ops.some((o) => o[0] === "order" && o[1] === "deleted_at" && o[2].ascending === false));
    });

    it("AssetService.listAssets supports filters, includeDescendants, ?expand=versions, cursor pagination, and listTrashedAssets contract", async () => {
        const projDefault = "10000000-0000-4000-8000-000000000001";
        const rootFolder = "20000000-0000-4000-8000-000000000001";
        const childFolder = "20000000-0000-4000-8000-000000000002";
        const a1 = "30000000-0000-4000-8000-000000000001";
        const a2 = "30000000-0000-4000-8000-000000000002";
        const aTrashed = "30000000-0000-4000-8000-000000000003";
        const m1 = "40000000-0000-4000-8000-000000000001";
        const m2 = "40000000-0000-4000-8000-000000000002";

        const h = createV1AssetHarness({
            projects: [{ id: projDefault, user_id: "user-1", is_default: true }],
            folders: [
                { id: rootFolder, project_id: projDefault, user_id: "user-1", parent_id: null },
                { id: childFolder, project_id: projDefault, user_id: "user-1", parent_id: rootFolder },
            ],
            assets: [
                { id: a1, project_id: projDefault, user_id: "user-1", folder_id: rootFolder, display_name: "Root Asset", source_type: "generation", favorited: true, metadata: {}, deleted_at: null, create_time: "2026-12-17T12:03:00.000Z" },
                { id: a2, project_id: projDefault, user_id: "user-1", folder_id: childFolder, display_name: "Child Asset", source_type: "upload", favorited: false, metadata: {}, deleted_at: null, create_time: "2026-12-17T12:02:00.000Z" },
                { id: aTrashed, project_id: projDefault, user_id: "user-1", folder_id: null, display_name: "Trashed Asset", source_type: "generation", favorited: false, metadata: {}, deleted_at: "2026-12-17T14:00:00.000Z", create_time: "2026-12-17T11:00:00.000Z" },
            ],
            media: [
                { id: m1, project_id: projDefault, user_id: "user-1", url: "https://cdn/m1.png", status: "success", media_type: "image", metadata: { width: 1024, height: 1024 } },
                { id: m2, project_id: projDefault, user_id: "user-1", url: "https://cdn/m2.png", status: "success", media_type: "image", metadata: { width: 1024, height: 1024 } },
            ],
            assetMedia: [
                { asset_id: a1, media_id: m1, version_number: 1, role: "output", is_primary: true },
                { asset_id: a2, media_id: m2, version_number: 1, role: "original", is_primary: true },
            ],
        });

        // Summary mode (expandVersions: false) with includeDescendants: true
        const page1 = await h.service.listAssets({
            userId: "user-1",
            projectId: "default",
            folderId: rootFolder,
            includeDescendants: true,
            expandVersions: false,
            limit: 1,
        });
        assert.equal(page1.data.length, 1);
        assert.equal(page1.data[0].id, a1);
        assert.equal(page1.data[0].primary_media_url, "https://cdn/m1.png");
        assert.equal(page1.data[0].version_count, 1);
        assert.equal("versions" in page1.data[0], false);
        assert.equal(page1.meta.has_more, true);

        const page2 = await h.service.listAssets({
            userId: "user-1",
            projectId: "default",
            folderId: rootFolder,
            includeDescendants: true,
            expandVersions: true,
            limit: 1,
            cursor: page1.meta.next_cursor,
        });
        assert.equal(page2.data.length, 1);
        assert.equal(page2.data[0].id, a2);
        assert.equal(Array.isArray(page2.data[0].versions), true);
        assert.equal(page2.data[0].versions[0].media_id, m2);
        assert.equal(page2.meta.has_more, false);

        // Shared contract with T3 TrashService: listTrashedAssets
        const trashRes = await h.service.listTrashedAssets({
            userId: "user-1",
            projectId: "default",
            limit: 20,
        });
        assert.equal(trashRes.items.length, 1);
        assert.equal(trashRes.items[0].id, aTrashed);
        assert.equal(trashRes.items[0].deleted_at, "2026-12-17T14:00:00.000Z");
        assert.deepEqual(trashRes.meta, { limit: 20, has_more: false, next_cursor: null });
    });

    it("AssetService.createAssetWithOptionalMedia handles empty, existing media_id, uploaded source, and DB rollback", async () => {
        const projDefault = "10000000-0000-4000-8000-000000000001";
        const existingMediaId = "40000000-0000-4000-8000-000000000010";

        const h = createV1AssetHarness({
            projects: [{ id: projDefault, user_id: "user-1", is_default: true }],
            media: [
                { id: existingMediaId, project_id: projDefault, user_id: "user-1", url: "https://cdn/existing.webp", status: "success", media_type: "image", metadata: { width: 800, height: 600 } },
            ],
        });

        // 1. Empty asset container
        const emptyAsset = await h.service.createAssetWithOptionalMedia({
            userId: "user-1",
            name: "Empty Shell",
            metadata: { note: "draft" },
        });
        assert.equal(emptyAsset.project_id, projDefault);
        assert.equal(emptyAsset.name, "Empty Shell");
        assert.equal(emptyAsset.version_count, 0);
        assert.deepEqual(emptyAsset.versions, []);

        // 2. Attach existing owned mediaId
        const fromMedia = await h.service.createAssetWithOptionalMedia({
            userId: "user-1",
            name: "From Existing",
            mediaId: existingMediaId,
        });
        assert.equal(fromMedia.primary_media_id, existingMediaId);
        assert.equal(fromMedia.primary_media_url, "https://cdn/existing.webp");
        assert.equal(fromMedia.versions[0].role, "original");
        assert.equal(fromMedia.versions[0].is_primary, true);

        // 3. Upload new source -> creates media + links as v1 primary
        const fromUpload = await h.service.createAssetWithOptionalMedia({
            userId: "user-1",
            name: "From File",
            source: { buffer: V1_PNG, originalname: "hero.png", mimetype: "image/png" },
        });
        assert.equal(fromUpload.version_count, 1);
        assert.ok(fromUpload.primary_media_id);
        assert.equal(fromUpload.versions[0].version_number, 1);

        // 4. Rollback storage + empty asset when media DB insert fails
        const hFail = createV1AssetHarness({
            projects: [{ id: projDefault, user_id: "user-1", is_default: true }],
            mediaInsertShouldFail: true,
        });
        await assert.rejects(
            () => hFail.service.createAssetWithOptionalMedia({
                userId: "user-1",
                source: { buffer: V1_PNG, originalname: "fail.png", mimetype: "image/png" },
            }),
            /DB media insert failed/
        );
        assert.equal(hFail.discardedKeys.length, 1);
        assert.equal(hFail.assetMap.size, 0);
    });

    it("AssetService.updateAssetV1 consolidates rename, folder move/unfile, favorite, primary pin/clear & metadata", async () => {
        const projId = "10000000-0000-4000-8000-000000000001";
        const folderId = "20000000-0000-4000-8000-000000000001";
        const assetId = "30000000-0000-4000-8000-000000000001";
        const m1 = "40000000-0000-4000-8000-000000000001";
        const m2 = "40000000-0000-4000-8000-000000000002";

        const h = createV1AssetHarness({
            projects: [{ id: projId, user_id: "user-1", is_default: true }],
            folders: [{ id: folderId, project_id: projId, user_id: "user-1", parent_id: null }],
            assets: [
                { id: assetId, project_id: projId, user_id: "user-1", folder_id: null, display_name: "Before", source_type: "generation", favorited: false, metadata: {}, deleted_at: null, create_time: "2026-12-17T12:00:00.000Z" },
            ],
            media: [
                { id: m1, project_id: projId, user_id: "user-1", url: "https://cdn/1.png", status: "success", media_type: "image", metadata: { width: 512, height: 512 } },
                { id: m2, project_id: projId, user_id: "user-1", url: "https://cdn/2.png", status: "success", media_type: "image", metadata: { width: 512, height: 512 } },
            ],
            assetMedia: [
                { asset_id: assetId, media_id: m1, version_number: 1, role: "output", is_primary: true },
                { asset_id: assetId, media_id: m2, version_number: 2, role: "edit", is_primary: false },
            ],
        });

        const updated = await h.service.updateAssetV1({
            assetId,
            userId: "user-1",
            name: "After Rename",
            folderId,
            favorited: true,
            primaryMediaId: m2,
            metadata: { curated: true },
        });
        assert.equal(updated.name, "After Rename");
        assert.equal(updated.folder_id, folderId);
        assert.equal(updated.favorited, true);
        assert.equal(updated.primary_media_id, m2);
        assert.equal(updated.primary_media_url, "https://cdn/2.png");
        assert.deepEqual(updated.metadata, { curated: true });

        // Unfile folder (folder_id: null) + clear primary (primary_media_id: null)
        const cleared = await h.service.updateAssetV1({
            assetId,
            userId: "user-1",
            folderId: null,
            primaryMediaId: null,
        });
        assert.equal(cleared.folder_id, null);
        assert.equal(cleared.primary_media_id, null);
        assert.equal(cleared.primary_media_url, null);
    });

    it("AssetService.deleteAssetV1, versions CRUD (list/attach/delete with zero auto-promote), and detachVersion", async () => {
        const projId = "10000000-0000-4000-8000-000000000001";
        const assetId = "30000000-0000-4000-8000-000000000001";
        const assetProc = "30000000-0000-4000-8000-000000000002";
        const assetFailed = "30000000-0000-4000-8000-000000000003";
        const m1 = "40000000-0000-4000-8000-000000000001";
        const m2 = "40000000-0000-4000-8000-000000000002";
        const mProc = "40000000-0000-4000-8000-000000000003";
        const mFail = "40000000-0000-4000-8000-000000000004";

        const h = createV1AssetHarness({
            projects: [{ id: projId, user_id: "user-1", is_default: true }],
            assets: [
                { id: assetId, project_id: projId, user_id: "user-1", folder_id: null, display_name: "Multi", source_type: "generation", favorited: false, metadata: {}, deleted_at: null, create_time: "2026-12-17T12:00:00.000Z" },
                { id: assetProc, project_id: projId, user_id: "user-1", folder_id: null, display_name: "Proc", source_type: "generation", favorited: false, metadata: {}, deleted_at: null, create_time: "2026-12-17T12:01:00.000Z" },
                { id: assetFailed, project_id: projId, user_id: "user-1", folder_id: null, display_name: "Failed", source_type: "generation", favorited: false, metadata: {}, deleted_at: null, create_time: "2026-12-17T12:02:00.000Z" },
            ],
            media: [
                { id: m1, project_id: projId, user_id: "user-1", url: "https://cdn.example.com/bucket/u1/v1.webp", status: "success", media_type: "image", metadata: { width: 1024, height: 1024 } },
                { id: m2, project_id: projId, user_id: "user-1", url: "https://cdn.example.com/bucket/u1/v2.webp", status: "success", media_type: "image", metadata: { width: 1024, height: 1024 } },
                { id: mProc, project_id: projId, user_id: "user-1", url: null, status: "processing", media_type: "image", metadata: { width: 1024, height: 1024 } },
                { id: mFail, project_id: projId, user_id: "user-1", url: null, status: "failed", media_type: "image", metadata: { width: 1024, height: 1024 } },
            ],
            assetMedia: [
                { asset_id: assetId, media_id: m1, version_number: 1, role: "output", is_primary: false },
                { asset_id: assetId, media_id: m2, version_number: 2, role: "edit", parent_media_id: m1, is_primary: true },
                { asset_id: assetProc, media_id: mProc, version_number: 1, role: "output", is_primary: true },
                { asset_id: assetFailed, media_id: mFail, version_number: 1, role: "output", is_primary: true },
            ],
        });

        // 1. listVersions ordered ascending
        const initialVersions = await h.service.listVersions({ assetId, userId: "user-1" });
        assert.deepEqual(initialVersions.map((v) => v.media_id), [m1, m2]);

        // 2. attachVersion via upload with setPrimary: false (m2 stays primary)
        const v3 = await h.service.attachVersion({
            assetId,
            userId: "user-1",
            source: { buffer: V1_PNG, originalname: "v3.png", mimetype: "image/png" },
            role: "edit",
            parentMediaId: m2,
            setPrimary: false,
        });
        assert.equal(v3.version_number, 3);
        assert.equal(v3.parent_media_id, m2);
        assert.equal(v3.is_primary, false);

        // 3. detachVersion into standalone asset (zero orphan window)
        const detachedAsset = await h.service.detachVersion({
            assetId,
            mediaId: v3.media_id,
            userId: "user-1",
            name: "Detached v3",
        });
        assert.equal(detachedAsset.name, "Detached v3");
        assert.equal(detachedAsset.source_asset_id, assetId);
        assert.equal(detachedAsset.primary_media_id, v3.media_id);
        assert.equal((await h.service.listVersions({ assetId, userId: "user-1" })).some((v) => v.media_id === v3.media_id), false);

        // 4. deleteVersion on primary m2 -> was_primary: true, media_reaped: true, ZERO auto-promote of m1!
        const delV2 = await h.service.deleteVersion({ assetId, mediaId: m2, userId: "user-1" });
        assert.deepEqual(delV2, {
            asset_id: assetId,
            media_id: m2,
            unlinked: true,
            was_primary: true,
            media_reaped: true,
            asset_deleted: false,
        });
        assert.ok(h.deletedStoragePaths.includes("u1/v2.webp"));
        const afterDelV2 = await h.service.getAsset({ assetId, userId: "user-1" });
        assert.equal(afterDelV2.primary_media_id, null);
        assert.equal(afterDelV2.versions[0].is_primary, false);

        // 5. deleteVersion on last remaining m1 -> asset_deleted: true
        const delV1 = await h.service.deleteVersion({ assetId, mediaId: m1, userId: "user-1" });
        assert.equal(delV1.asset_deleted, true);
        assert.equal(delV1.media_reaped, true);
        assert.equal(h.assetMap.has(assetId), false);

        // 6. deleteAssetV1 & deleteVersion & detachVersion reject in-flight with 409 media_processing
        await assert.rejects(
            () => h.service.deleteAssetV1({ assetId: assetProc, userId: "user-1" }),
            (err) => err instanceof MediaConflictError && err.statusCode === 409 && err.code === "media_processing"
        );
        await assert.rejects(
            () => h.service.deleteVersion({ assetId: assetProc, mediaId: mProc, userId: "user-1" }),
            (err) => err instanceof MediaConflictError && err.statusCode === 409 && err.code === "media_processing"
        );
        await assert.rejects(
            () => h.service.detachVersion({ assetId: assetProc, mediaId: mProc, userId: "user-1" }),
            (err) => err instanceof MediaConflictError && err.statusCode === 409 && err.code === "media_processing"
        );

        // 7. deleteAssetV1 on failed-only bypasses trash and hard-deletes immediately
        const delFail = await h.service.deleteAssetV1({ assetId: assetFailed, userId: "user-1", permanent: false });
        assert.equal(delFail.deleted, true);
        assert.equal(h.assetMap.has(assetFailed), false);

        // 8. deleteAssetV1 default (permanent: false) soft-deletes, then permanent: true hard-deletes + reaps orphan media
        const softDeleted = await h.service.deleteAssetV1({ assetId: detachedAsset.id, userId: "user-1", permanent: false });
        assert.equal(softDeleted.id, detachedAsset.id);
        assert.equal(softDeleted.trashed, true);
        assert.ok(softDeleted.deleted_at);

        const hardDeleted = await h.service.deleteAssetV1({ assetId: detachedAsset.id, userId: "user-1", permanent: true });
        assert.deepEqual(hardDeleted, {
            id: detachedAsset.id,
            deleted: true,
            unlinked_media_count: 1,
            reaped_media_count: 1,
        });
        assert.equal(h.assetMap.has(detachedAsset.id), false);
    });

    it("assetsController v1 handlers emit canonical { data } / { data, meta }, 201 on POST, 200 on GET/PATCH/DELETE, and forward errors via next(err)", async () => {
        const stubAssetService = {
            setResolveProjectId() {},
            async listAssets(args) { return { data: [{ id: "a1", args }], meta: { limit: 20, has_more: false, next_cursor: null } }; },
            async createAssetWithOptionalMedia(args) { return { id: "a-new", name: args.name }; },
            async getAsset({ assetId }) { return { id: assetId }; },
            async updateAssetV1({ assetId, name }) { return { id: assetId, name }; },
            async deleteAssetV1({ assetId, permanent }) { return permanent ? { id: assetId, deleted: true } : { id: assetId, trashed: true }; },
            async listVersions({ assetId }) { return [{ media_id: "m1", asset_id: assetId }]; },
            async attachVersion({ assetId, mediaId }) { return { asset_id: assetId, media_id: mediaId, version_number: 2 }; },
            async deleteVersion({ assetId, mediaId }) { return { asset_id: assetId, media_id: mediaId, unlinked: true }; },
            async detachVersion({ assetId, mediaId }) { return { id: "a-detached", source_asset_id: assetId, primary_media_id: mediaId }; },
        };

        configureWorkspace({ assetService: stubAssetService });

        const invoke = async (handler, req) => {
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
            const listRes = await invoke(assetsController.listAssets, {
                user: { id: "u1" },
                query: { expand: "versions", include_descendants: "true", favorited: "true" },
            });
            assert.equal(listRes.status, 200);
            assert.equal(listRes.body.data[0].args.expandVersions, true);
            assert.equal(listRes.body.data[0].args.includeDescendants, true);
            assert.ok(listRes.body.meta);

            const badExpand = await invoke(assetsController.listAssets, {
                user: { id: "u1" },
                query: { expand: "unknown" },
            });
            assert.equal(badExpand.forwardedErr.statusCode, 400);

            const createRes = await invoke(assetsController.createAsset, {
                user: { id: "u1" },
                body: { name: "New" },
            });
            assert.equal(createRes.status, 201);
            assert.deepEqual(createRes.body, { data: { id: "a-new", name: "New" } });

            const getRes = await invoke(assetsController.getAsset, {
                user: { id: "u1" },
                params: { id: "a1" },
            });
            assert.equal(getRes.status, 200);
            assert.deepEqual(getRes.body, { data: { id: "a1" } });

            const patchRes = await invoke(assetsController.updateAsset, {
                user: { id: "u1" },
                params: { id: "a1" },
                body: { name: "Renamed" },
            });
            assert.equal(patchRes.status, 200);
            assert.deepEqual(patchRes.body, { data: { id: "a1", name: "Renamed" } });

            const emptyPatch = await invoke(assetsController.updateAsset, {
                user: { id: "u1" },
                params: { id: "a1" },
                body: {},
            });
            assert.equal(emptyPatch.forwardedErr.statusCode, 400);

            const delSoft = await invoke(assetsController.deleteAsset, {
                user: { id: "u1" },
                params: { id: "a1" },
                query: {},
            });
            assert.equal(delSoft.status, 200);
            assert.deepEqual(delSoft.body, { data: { id: "a1", trashed: true } });

            const listVer = await invoke(assetsController.listAssetVersions, {
                user: { id: "u1" },
                params: { id: "a1" },
            });
            assert.equal(listVer.status, 200);
            assert.equal(listVer.body.data.length, 1);

            const attachVer = await invoke(assetsController.attachAssetVersion, {
                user: { id: "u1" },
                params: { id: "a1" },
                body: { media_id: "00000000-0000-4000-8000-000000000009", role: "edit" },
            });
            assert.equal(attachVer.status, 201);
            assert.equal(attachVer.body.data.version_number, 2);

            const delVer = await invoke(assetsController.deleteAssetVersion, {
                user: { id: "u1" },
                params: { id: "a1", media_id: "m1" },
            });
            assert.equal(delVer.status, 200);
            assert.deepEqual(delVer.body, { data: { asset_id: "a1", media_id: "m1", unlinked: true } });

            const detachVer = await invoke(assetsController.detachAssetVersion, {
                user: { id: "u1" },
                params: { id: "a1", media_id: "m1" },
                body: { name: "Split" },
            });
            assert.equal(detachVer.status, 201);
            assert.equal(detachVer.body.data.id, "a-detached");
        } finally {
            configureWorkspace({ assetService: null });
        }
    });
});
