import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import {
    configureAssets,
    createAsset,
    getAssetById,
    listProjectAssets,
    updateAsset,
    deleteAsset,
    setAssetPrimaryMedia,
    AssetService,
    MediaError,
    MediaValidationError,
    MediaConflictError,
} from "#media/tools";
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
        configureAssets({
            db: store.db,
            assetRepository: store.assetRepo,
            assetMediaRepository: store.assetMediaRepo,
            assetService: null,
        });
    });

    after(() => {
        configureAssets({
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
            configureAssets({ db: store.db, assetRepository: store.assetRepo, assetMediaRepository: store.assetMediaRepo });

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
            configureAssets({ db: store.db, assetRepository: store.assetRepo, assetMediaRepository: store.assetMediaRepo });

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
            configureAssets({ db: store.db, assetRepository: store.assetRepo, assetMediaRepository: store.assetMediaRepo });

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
            configureAssets({ db: store.db, assetRepository: store.assetRepo, assetMediaRepository: store.assetMediaRepo });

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
            configureAssets({ db: store.db, assetService: service });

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
            configureAssets({ db: store.db, assetService: service });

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
            configureAssets({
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
            configureAssets({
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
