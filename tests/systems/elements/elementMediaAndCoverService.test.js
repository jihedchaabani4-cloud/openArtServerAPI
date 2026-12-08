import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ElementMediaService, ElementService, ElementMediaRepository } from "#elements/tools";
import { ELEMENT_REFERENCE_UPLOAD_POLICY, ELEMENT_SHEET_UPLOAD_POLICY } from "#media/tools";
import { CrudServiceError } from "#shared";
import { createPreUploadElementCapacityGuard } from "../../../src/systems/media/internal/elements/middleware/elementUploadGuard.js";

// ─── Source: elementMediaServiceMigrated.test.js ───
{
process.env.NODE_ENV = "test";


describe("ElementMediaService — Standalone element_media & OwnershipService (Ticket #8)", () => {
    let mockDb;
    let elementsStore;
    let mediaStore;
    let elemMediaStore;
    let mockUploadService;
    let uploadCalls;
    let attachCalls;
    let discardCalls;
    let storageDeleteCalls;
    let service;

    const ELEMENT_ID = "00000000-0000-0000-0000-000000000001";
    const PROJECT_ID = "00000000-0000-0000-0000-000000000100";
    const USER_ID = "00000000-0000-0000-0000-000000000002";

    const mockAssertOwns = async (resourceType, id, userId) => {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", { statusCode: 401, errorCode: "UNAUTHORIZED" });
        }
        if (resourceType === "element") {
            const elem = elementsStore.find((e) => e.id === id || e.workflow_id === id);
            if (!elem || elem.user_id !== userId) {
                throw new CrudServiceError("Element not found", { statusCode: 404, errorCode: "NOT_FOUND" });
            }
            return elem;
        }
        if (resourceType === "media") {
            const m = mediaStore.find((item) => item.id === id);
            if (!m || (m.user_id && m.user_id !== userId)) {
                throw new CrudServiceError("Media not found", { statusCode: 404, errorCode: "NOT_FOUND" });
            }
            return m;
        }
        throw new CrudServiceError("Not found", { statusCode: 404, errorCode: "NOT_FOUND" });
    };

    beforeEach(() => {
        elementsStore = [
            {
                id: ELEMENT_ID,
                workflow_id: null,
                project_id: PROJECT_ID,
                user_id: USER_ID,
                primary_media_id: null,
                name: "Test Element",
            },
        ];
        mediaStore = [];
        elemMediaStore = [];
        uploadCalls = [];
        attachCalls = [];
        discardCalls = [];
        storageDeleteCalls = [];

        mockDb = {
            elements: {
                resolveRecord: async (id) => elementsStore.find((e) => e.id === id || e.workflow_id === id) || null,
                findById: async (id) => elementsStore.find((e) => e.id === id) || null,
                update: async (id, patch) => {
                    const elem = elementsStore.find((e) => e.id === id);
                    if (elem) Object.assign(elem, patch);
                    return elem;
                },
            },
            media: {
                findById: async (id) => mediaStore.find((m) => m.id === id) || null,
                createMedia: async (payload) => {
                    const row = {
                        id: `00000000-0000-0000-0000-00000000007${mediaStore.length + 1}`,
                        status: "success",
                        user_id: USER_ID,
                        ...payload,
                    };
                    mediaStore.push(row);
                    return row;
                },
                deleteById: async (id) => {
                    const idx = mediaStore.findIndex((m) => m.id === id);
                    if (idx !== -1) mediaStore.splice(idx, 1);
                    return true;
                },
            },
            elementMedia: {
                findByElement: async (elemId) => elemMediaStore.filter((em) => em.element_id === elemId),
                getPrimaryMedia: async (elemId) =>
                    elemMediaStore.find((em) => em.element_id === elemId && em.is_primary === true) || null,
                attachMedia: async ({ elementId, mediaId, role = "detail", maxAllowed = null, autoPrimary = true }) => {
                    attachCalls.push({ elementId, mediaId, role, maxAllowed, autoPrimary });
                    const currentRoleLinks = elemMediaStore.filter(
                        (em) => em.element_id === elementId && em.role === role
                    );
                    if (maxAllowed !== null && currentRoleLinks.length >= maxAllowed) {
                        const err = new Error(`Maximum ${maxAllowed} reference images allowed per element`);
                        err.code = "23514";
                        err.hint = "element_media_quota_exceeded";
                        throw err;
                    }
                    const hasPrimary = elemMediaStore.some((em) => em.element_id === elementId && em.is_primary === true);
                    const isPrimary = Boolean(autoPrimary && !hasPrimary);
                    const link = {
                        element_id: elementId,
                        media_id: mediaId,
                        role,
                        is_primary: isPrimary,
                        is_existing: false,
                    };
                    elemMediaStore.push(link);
                    return link;
                },
                unlinkAndReapOrphan: async (elementId, mediaId, role = null) => {
                    const idx = elemMediaStore.findIndex(
                        (em) => em.element_id === elementId && em.media_id === mediaId && (!role || em.role === role)
                    );
                    if (idx === -1) return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: 0, was_primary: false };
                    const [removed] = elemMediaStore.splice(idx, 1);
                    const remaining = elemMediaStore.filter((em) => em.media_id === mediaId).length;
                    let storageUrl = null;
                    if (remaining === 0) {
                        const mIdx = mediaStore.findIndex((m) => m.id === mediaId);
                        if (mIdx !== -1) {
                            storageUrl = mediaStore[mIdx].url || null;
                            mediaStore.splice(mIdx, 1);
                        }
                    }
                    return {
                        unlinked: true,
                        is_orphan: remaining === 0,
                        storage_url: storageUrl,
                        remaining_links: remaining,
                        was_primary: Boolean(removed.is_primary),
                    };
                },
            },
        };

        mockUploadService = {
            upload: async ({ files, policy, maxFiles, userId, folder }) => {
                uploadCalls.push({ files, policy, maxFiles, userId, folder });
                const uploaded = files.map((f, idx) => ({
                    storageKey: `${userId}/${policy.storageFolder}/file-${idx + 1}.webp`,
                    url: `https://storage.test/${policy.storageFolder}/file-${idx + 1}.webp`,
                    width: 512,
                    height: 512,
                    format: "WEBP",
                }));
                return { uploaded, files: uploaded };
            },
            discard: async (keys) => {
                discardCalls.push(keys);
            },
        };

        service = new ElementMediaService({
            db: mockDb,
            storageService: {
                deleteByUrl: async (url) => {
                    storageDeleteCalls.push(url);
                },
            },
            mediaUploadService: mockUploadService,
            assertOwns: mockAssertOwns,
        });
    });

    describe("0. Constructor & Dependency Validation", () => {
        it("throws if db is missing", () => {
            assert.throws(
                () => new ElementMediaService({
                    storageService: {},
                    mediaUploadService: mockUploadService,
                }),
                /ElementMediaService requires db/
            );
        });

        it("throws if mediaUploadService is missing", () => {
            assert.throws(
                () => new ElementMediaService({
                    db: mockDb,
                    storageService: {},
                }),
                /ElementMediaService requires mediaUploadService with an upload method/
            );
        });
    });

    describe("1. addReferenceMedia", () => {
        it("unauthenticated / 'anonymous' -> 401", async () => {
            for (const badUser of [null, undefined, "", "anonymous"]) {
                await assert.rejects(
                    () => service.addReferenceMedia({
                        elementId: ELEMENT_ID,
                        file: { buffer: Buffer.from("img") },
                        userId: badUser,
                        projectId: PROJECT_ID,
                    }),
                    (err) => err instanceof CrudServiceError && err.statusCode === 401
                );
            }
        });

        it("cross-tenant mediaId and elementId -> 404", async () => {
            await assert.rejects(
                () => service.addReferenceMedia({
                    elementId: ELEMENT_ID,
                    file: { buffer: Buffer.from("img") },
                    userId: "foreign-user-999",
                    projectId: PROJECT_ID,
                }),
                (err) => err instanceof CrudServiceError && err.statusCode === 404
            );

            mediaStore.push({
                id: "00000000-0000-0000-0000-000000000999",
                user_id: "other-user",
                project_id: PROJECT_ID,
                url: "https://storage.test/foreign.png",
            });

            await assert.rejects(
                () => service.addReferenceMedia({
                    elementId: ELEMENT_ID,
                    mediaId: "00000000-0000-0000-0000-000000000999",
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err instanceof CrudServiceError && err.statusCode === 404
            );
        });

        it("new file upload: calls mediaUploadService.upload with ELEMENT_REFERENCE_UPLOAD_POLICY and attaches via elementMedia.attachMedia with maxAllowed=6", async () => {
            const res = await service.addReferenceMedia({
                elementId: ELEMENT_ID,
                file: { buffer: Buffer.from("ref-img"), mimetype: "image/png" },
                userId: USER_ID,
                projectId: PROJECT_ID,
            });

            assert.equal(res.ok, true);
            assert.equal(uploadCalls.length, 1);
            assert.equal(uploadCalls[0].policy, ELEMENT_REFERENCE_UPLOAD_POLICY);
            assert.equal(uploadCalls[0].policy.storageFolder, "element-references");

            assert.equal(attachCalls.length, 1);
            assert.equal(attachCalls[0].elementId, ELEMENT_ID);
            assert.equal(attachCalls[0].role, "detail");
            assert.equal(attachCalls[0].maxAllowed, 6);
            assert.equal(attachCalls[0].autoPrimary, true);
            assert.equal(res.media.is_primary, true);
            assert.equal(elementsStore[0].primary_media_id, null, "Must not dual-write dropped element.primary_media_id");
        });

        it("existing mediaId: attaches via elementMedia.attachMedia with maxAllowed=6 (no storage upload)", async () => {
            const existingMedia = {
                id: "00000000-0000-0000-0000-000000000099",
                user_id: USER_ID,
                project_id: PROJECT_ID,
                url: "https://storage.test/existing/m99.png",
            };
            mediaStore.push(existingMedia);

            const res = await service.addReferenceMedia({
                elementId: ELEMENT_ID,
                mediaId: existingMedia.id,
                userId: USER_ID,
                projectId: PROJECT_ID,
            });

            assert.equal(res.ok, true);
            assert.equal(uploadCalls.length, 0, "No upload call for existing mediaId");
            assert.equal(attachCalls.length, 1);
            assert.equal(attachCalls[0].elementId, ELEMENT_ID);
            assert.equal(attachCalls[0].role, "detail");
            assert.equal(attachCalls[0].maxAllowed, 6);
            assert.equal(attachCalls[0].mediaId, existingMedia.id);
        });

        it("client sends folder=character-sheets -> still stored under element-references", async () => {
            await service.addReferenceMedia({
                elementId: ELEMENT_ID,
                file: { buffer: Buffer.from("hack") },
                userId: USER_ID,
                projectId: PROJECT_ID,
                folder: "character-sheets",
            });

            assert.equal(uploadCalls.length, 1);
            assert.equal(uploadCalls[0].policy.storageFolder, "element-references");
            assert.equal(uploadCalls[0].folder, undefined, "Client folder parameter must not be passed to upload");
        });
    });

    describe("2. setSheetMedia", () => {
        it("rejects missing or anonymous userId with 401", async () => {
            await assert.rejects(
                () => service.setSheetMedia({
                    elementId: ELEMENT_ID,
                    file: { buffer: Buffer.from("sheet") },
                    userId: "anonymous",
                    projectId: PROJECT_ID,
                }),
                (err) => err instanceof CrudServiceError && err.statusCode === 401
            );
        });

        it("calls mediaUploadService.upload with ELEMENT_SHEET_UPLOAD_POLICY and attaches with role='sheet' and promotes primary via element_media", async () => {
            const res = await service.setSheetMedia({
                elementId: ELEMENT_ID,
                file: { buffer: Buffer.from("sheet-img"), mimetype: "image/png" },
                userId: USER_ID,
                projectId: PROJECT_ID,
            });

            assert.equal(res.ok, true);
            assert.equal(uploadCalls.length, 1);
            assert.equal(uploadCalls[0].policy, ELEMENT_SHEET_UPLOAD_POLICY);
            assert.equal(uploadCalls[0].policy.storageFolder, "element-sheets");

            assert.equal(attachCalls.length, 1);
            assert.equal(attachCalls[0].role, "sheet", "New sheet rows must use role 'sheet' per keep-old quota decision");
            assert.equal(attachCalls[0].autoPrimary, true);
        });

        it("Scenario A (keep-old): element with 1 sheet + 5 references allows adding a 6th reference", async () => {
            await service.setSheetMedia({
                elementId: ELEMENT_ID,
                file: { buffer: Buffer.from("sheet-img"), mimetype: "image/png" },
                userId: USER_ID,
                projectId: PROJECT_ID,
            });

            for (let i = 1; i <= 5; i++) {
                elemMediaStore.push({ element_id: ELEMENT_ID, media_id: `m-ref-${i}`, role: "detail", is_primary: false });
            }

            const capacity = await service.assertUploadAllowed({
                elementId: ELEMENT_ID,
                userId: USER_ID,
            });
            assert.equal(capacity.allowed, true);
            assert.equal(capacity.currentCount, 5, "Sheet (role: sheet) must not be counted as a detail slot");
            assert.equal(capacity.remainingSlots, 1);

            const addRes = await service.addReferenceMedia({
                elementId: ELEMENT_ID,
                file: { buffer: Buffer.from("ref-6"), mimetype: "image/png" },
                userId: USER_ID,
            });
            assert.equal(addRes.ok, true);
        });

        it("Scenario D2 (keep-old): replace sheet twice, sheets do not consume detail quota", async () => {
            await service.setSheetMedia({
                elementId: ELEMENT_ID,
                file: { buffer: Buffer.from("sheet-1"), mimetype: "image/png" },
                userId: USER_ID,
                projectId: PROJECT_ID,
            });
            await service.setSheetMedia({
                elementId: ELEMENT_ID,
                file: { buffer: Buffer.from("sheet-2"), mimetype: "image/png" },
                userId: USER_ID,
                projectId: PROJECT_ID,
            });

            for (let i = 1; i <= 5; i++) {
                elemMediaStore.push({ element_id: ELEMENT_ID, media_id: `m-ref-${i}`, role: "detail", is_primary: false });
            }

            const capacity = await service.assertUploadAllowed({
                elementId: ELEMENT_ID,
                userId: USER_ID,
            });
            assert.equal(capacity.allowed, true);
            assert.equal(capacity.currentCount, 5, "Neither replaced sheet takes a detail slot");
            assert.equal(capacity.remainingSlots, 1);
        });

        it("an element with no primary promotes the sheet via element_media.is_primary without dual-writing element.primary_media_id", async () => {
            elementsStore[0].primary_media_id = null;

            const res = await service.setSheetMedia({
                elementId: ELEMENT_ID,
                file: { buffer: Buffer.from("sheet-img"), mimetype: "image/png" },
                userId: USER_ID,
                projectId: PROJECT_ID,
            });

            assert.equal(attachCalls[0].autoPrimary, true, "autoPrimary must be true");
            assert.equal(elemMediaStore[0].is_primary, true, "element_media.is_primary must be true (single source of truth)");
            assert.equal(elementsStore[0].primary_media_id, null, "Must not dual-write dropped element.primary_media_id");
            assert.ok(res.media.id);
        });

        it("sheet failure mid-way rolls back link, media row, storage, and restores prior cover in element_media", async () => {
            const OLD_SHEET_MEDIA_ID = "00000000-0000-0000-0000-000000000088";
            elemMediaStore.push({
                element_id: ELEMENT_ID,
                media_id: OLD_SHEET_MEDIA_ID,
                role: "detail",
                is_primary: true,
            });

            mockDb.elementMedia.setPrimaryMedia = async () => {
                throw new Error("Post-attach setPrimaryMedia failure");
            };

            await assert.rejects(
                () => service.setSheetMedia({
                    elementId: ELEMENT_ID,
                    file: { buffer: Buffer.from("new-sheet-payload"), mimetype: "image/png" },
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err.message === "Post-attach setPrimaryMedia failure"
            );

            assert.equal(
                elemMediaStore.find((em) => em.media_id === OLD_SHEET_MEDIA_ID)?.is_primary,
                true,
                "Rollback must preserve established primary in element_media"
            );
            assert.equal(elemMediaStore.length, 1, "Newly attached sheet link must be unlinked on failure");
            assert.equal(mediaStore.length, 0, "Newly created media row must be deleted on failure");
            assert.equal(discardCalls.length, 1, "Uploaded sheet storage must be discarded on failure");
        });
    });

    describe("4. Quota Enforcement & Rollback Integration", () => {
        it("7th existing mediaId -> LIMIT_EXCEEDED", async () => {
            for (let i = 1; i <= 6; i++) {
                elemMediaStore.push({ element_id: ELEMENT_ID, media_id: `m-d-${i}`, role: "detail", is_primary: i === 1 });
            }
            const existing7 = {
                id: "00000000-0000-0000-0000-000000000007",
                user_id: USER_ID,
                project_id: PROJECT_ID,
                url: "https://storage.test/7.png",
            };
            mediaStore.push(existing7);

            await assert.rejects(
                () => service.addReferenceMedia({
                    elementId: ELEMENT_ID,
                    mediaId: existing7.id,
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err.statusCode === 400 && (err.errorCode === "LIMIT_EXCEEDED" || err.code === "LIMIT_EXCEEDED")
            );
        });

        it("7th NEW file (atomic RPC race) -> LIMIT_EXCEEDED, media row deleted, and storage discarded", async () => {
            for (let i = 1; i <= 6; i++) {
                elemMediaStore.push({ element_id: ELEMENT_ID, media_id: `m-d-${i}`, role: "detail", is_primary: i === 1 });
            }
            // Simulate race where pre-check sees 5 links, but atomic RPC sees 6 and rejects
            mockDb.elementMedia.findByElement = async () => elemMediaStore.slice(0, 5);

            await assert.rejects(
                () => service.addReferenceMedia({
                    elementId: ELEMENT_ID,
                    file: { buffer: Buffer.from("7th-file") },
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err.statusCode === 400 && (err.errorCode === "LIMIT_EXCEEDED" || err.code === "LIMIT_EXCEEDED")
            );

            assert.equal(mediaStore.length, 0, "Created media row must be deleted on quota rollback");
            assert.equal(discardCalls.length, 1, "Uploaded storage must be discarded on quota rollback");
        });

        it("pre-existing mediaId never deleted on failure", async () => {
            const preExisting = {
                id: "00000000-0000-0000-0000-000000000999",
                user_id: USER_ID,
                project_id: PROJECT_ID,
                url: "https://storage.test/keep-me.png",
            };
            mediaStore.push(preExisting);
            mockDb.elementMedia.attachMedia = async () => {
                throw new CrudServiceError("Attach failed", { statusCode: 500, errorCode: "DB_ERROR" });
            };

            await assert.rejects(
                () => service.addReferenceMedia({
                    elementId: ELEMENT_ID,
                    mediaId: preExisting.id,
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err.statusCode === 500
            );

            assert.ok(mediaStore.find((m) => m.id === preExisting.id), "Pre-existing media row must NEVER be deleted");
            assert.equal(discardCalls.length, 0, "Pre-existing mediaId must never have storage discarded");
        });
    });

    describe("5. Ownership & Capacity Guard Hardening (STD-02, STD-03)", () => {
        it("assertUploadAllowed: unauthenticated / anonymous -> 401", async () => {
            await assert.rejects(
                () => service.assertUploadAllowed({ elementId: ELEMENT_ID, userId: null }),
                (err) => err.statusCode === 401 && err.errorCode === "UNAUTHORIZED"
            );
            await assert.rejects(
                () => service.assertUploadAllowed({ elementId: ELEMENT_ID, userId: "anonymous" }),
                (err) => err.statusCode === 401 && err.errorCode === "UNAUTHORIZED"
            );
        });

        it("assertUploadAllowed: cross-tenant access -> 404", async () => {
            await assert.rejects(
                () => service.assertUploadAllowed({ elementId: ELEMENT_ID, userId: "foreign-user" }),
                (err) => err.statusCode === 404 && err.errorCode === "NOT_FOUND"
            );
        });

        it("assertUploadAllowed counts strictly role === 'detail' matching RPC, ignoring non-detail roles", async () => {
            mockDb.elementMedia.findByElement = async () => [
                { media_id: "m-1", role: "detail" },
                { media_id: "m-2", role: "detail" },
                { media_id: "m-3", role: "detail" },
                { media_id: "m-4", role: "detail" },
                { media_id: "m-5", role: "detail" },
                { media_id: "m-sheet", role: "sheet" },
            ];

            const cap = await service.assertUploadAllowed({ elementId: ELEMENT_ID, userId: USER_ID });
            assert.equal(cap.allowed, true);
            assert.equal(cap.currentCount, 5, "Only role === 'detail' links must be counted");
            assert.equal(cap.remainingSlots, 1);
            assert.equal(cap.elementId, ELEMENT_ID);
        });

        it("removeReferenceMedia: unauthenticated / anonymous -> 401", async () => {
            await assert.rejects(
                () => service.removeReferenceMedia({ elementId: ELEMENT_ID, mediaId: "m-1", userId: null }),
                (err) => err.statusCode === 401 && err.errorCode === "UNAUTHORIZED"
            );
            await assert.rejects(
                () => service.removeReferenceMedia({ elementId: ELEMENT_ID, mediaId: "m-1", userId: "anonymous" }),
                (err) => err.statusCode === 401 && err.errorCode === "UNAUTHORIZED"
            );
        });

        it("removeReferenceMedia: cross-tenant access -> 404", async () => {
            await assert.rejects(
                () => service.removeReferenceMedia({ elementId: ELEMENT_ID, mediaId: "m-1", userId: "foreign-user" }),
                (err) => err.statusCode === 404 && err.errorCode === "NOT_FOUND"
            );
        });

        it("removeReferenceMedia: deletes storage ONLY when 3-table RPC returns is_orphan=true", async () => {
            const sharedMedia = { id: "m-shared", url: "https://storage.test/shared.png", user_id: USER_ID };
            mediaStore.push(sharedMedia);
            elemMediaStore.push({ element_id: ELEMENT_ID, media_id: "m-shared", role: "detail", is_primary: false });
            elemMediaStore.push({ element_id: "other-elem", media_id: "m-shared", role: "detail", is_primary: false });

            await service.removeReferenceMedia({ elementId: ELEMENT_ID, mediaId: "m-shared", userId: USER_ID });
            assert.equal(storageDeleteCalls.length, 0, "Shared media storage must NOT be deleted");

            const orphanMedia = { id: "m-orphan", url: "https://storage.test/orphan.png", user_id: USER_ID };
            mediaStore.push(orphanMedia);
            elemMediaStore.push({ element_id: ELEMENT_ID, media_id: "m-orphan", role: "detail", is_primary: false });

            await service.removeReferenceMedia({ elementId: ELEMENT_ID, mediaId: "m-orphan", userId: USER_ID });
            assert.deepEqual(storageDeleteCalls, ["https://storage.test/orphan.png"]);
        });
    });
});
}

// ─── Source: elementCoverConcurrencyAndLifecycleBoundary.test.js ───
{
describe("Element Cover Concurrency and Lifecycle Boundary Contract (element_media)", () => {
    let repo;
    let mediaStore;
    let elementsStore;
    let mockDb;
    let mediaService;
    let elementService;

    const ELEMENT_ID = "00000000-0000-0000-0000-000000000001";
    const PROJECT_ID = "proj-1";

    beforeEach(() => {
        ElementMediaRepository.enableTestMemoryFallback();
        ElementMediaRepository.clearMemory();

        repo = new ElementMediaRepository();
        mediaStore = [];
        elementsStore = [
            {
                id: ELEMENT_ID,
                workflow_id: null,
                project_id: PROJECT_ID,
                user_id: "user-1",
                primary_media_id: null,
                name: "Relic of Eternity",
                description: "An ancient elemental artifact",
                create_time: new Date().toISOString(),
            },
        ];

        mockDb = {
            elements: {
                resolveRecord: async (id) => elementsStore.find((e) => e.id === id || e.workflow_id === id) || null,
                findById: async (id) => elementsStore.find((e) => e.id === id) || null,
                findByProject: async (projectId) => elementsStore.filter((e) => e.project_id === projectId),
                list: async ({ projectId }) => elementsStore.filter((e) => !projectId || e.project_id === projectId),
                update: async (id, patch) => {
                    const elem = elementsStore.find((e) => e.id === id);
                    if (elem) Object.assign(elem, patch);
                    return elem;
                },
            },
            media: {
                createMedia: async ({ url, project_id }) => {
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    const row = { id: `m-${mediaStore.length + 1}`, url, project_id };
                    mediaStore.push(row);
                    return row;
                },
                findById: async (id) => mediaStore.find((m) => m.id === id) || null,
                deleteById: async (id) => {
                    const idx = mediaStore.findIndex((m) => m.id === id);
                    if (idx >= 0) mediaStore.splice(idx, 1);
                },
            },
            elementMedia: repo,
        };

        mediaService = new ElementMediaService({
            db: mockDb,
            storageService: {},
            mediaUploadService: {
                upload: async ({ files }) => ({
                    uploaded: files.map((f) => ({
                        url: typeof f === "string" ? f : f?.url || "https://example.com/m.png",
                        storageKey: "user-1/element-references/m.png",
                    })),
                }),
                discard: async () => ({}),
            },
            assertOwns: async (_resourceType, id) =>
                elementsStore.find((e) => e.id === id) || { id, project_id: PROJECT_ID, user_id: "user-1" },
        });
        elementService = new ElementService({ db: mockDb, mediaService, assertOwns: async () => true });
    });

    afterEach(() => {
        ElementMediaRepository.disableTestMemoryFallback();
    });

    it("1 & 2. Simultaneous initial uploads cannot create >1 primary relation or replace established Cover ('first attachment wins')", async () => {
        const [uploadA, uploadB] = await Promise.all([
            mediaService.addReferenceMedia({
                elementId: ELEMENT_ID,
                imageUrl: "https://example.com/asset_first.png",
                userId: "user-1",
            }),
            mediaService.addReferenceMedia({
                elementId: ELEMENT_ID,
                imageUrl: "https://example.com/asset_second.png",
                userId: "user-1",
            }),
        ]);

        assert.equal(uploadA.ok, true, "Upload A must succeed");
        assert.equal(uploadB.ok, true, "Upload B must succeed");

        const relations = await repo.findByElement(ELEMENT_ID);
        assert.equal(relations.length, 2, "Both images must be linked to element_media");

        const primaryRelations = relations.filter((r) => r.is_primary);
        assert.equal(primaryRelations.length, 1, "Must contain EXACTLY one primary relation");

        const firstMediaId = uploadA.media.id;
        const secondMediaId = uploadB.media.id;
        const firstRel = relations.find((r) => (r.media_id || r.id) === firstMediaId);
        const secondRel = relations.find((r) => (r.media_id || r.id) === secondMediaId);

        assert.equal(firstRel.is_primary, true, "First attachment must be primary Cover");
        assert.equal(secondRel.is_primary, false, "Second attachment must NOT replace established Cover");
    });

    it("3. Subsequent upload after established Cover preserves Cover untouched", async () => {
        await mediaService.addReferenceMedia({
            elementId: ELEMENT_ID,
            imageUrl: "https://example.com/cover_initial.png",
            userId: "user-1",
        });

        const later = await mediaService.addReferenceMedia({
            elementId: ELEMENT_ID,
            imageUrl: "https://example.com/reference_later.png",
            userId: "user-1",
        });

        assert.equal(later.ok, true);
        assert.equal(later.media.is_primary, false, "Later upload must have is_primary: false");

        const relations = await repo.findByElement(ELEMENT_ID);
        assert.equal(relations.length, 2);
        assert.equal(relations[0].is_primary, true, "Initial Cover preserved");
        assert.equal(relations[1].is_primary, false, "New image is detail reference");
    });

    it("4. Deleting a non-cover reference image does NOT clear or change the existing Cover", async () => {
        await mediaService.addReferenceMedia({
            elementId: ELEMENT_ID,
            imageUrl: "https://example.com/cover.png",
            userId: "user-1",
        });
        const detailUpload = await mediaService.addReferenceMedia({
            elementId: ELEMENT_ID,
            imageUrl: "https://example.com/detail.png",
            userId: "user-1",
        });

        await mediaService.removeReferenceMedia({
            elementId: ELEMENT_ID,
            mediaId: detailUpload.media.id,
            userId: "user-1",
        });

        const relations = await repo.findByElement(ELEMENT_ID);
        assert.equal(relations.length, 1);
        assert.equal(relations[0].is_primary, true, "Cover must remain is_primary = true");

        const detail = await elementService.getElementById(ELEMENT_ID);
        assert.equal(detail.primary_media_url, "https://example.com/cover.png");
        assert.equal(detail.reference_images_count, 1);
    });

    it("5. Deleting the Cover image leaves primary_media_url: null and does NOT auto-promote remaining images", async () => {
        const coverUpload = await mediaService.addReferenceMedia({
            elementId: ELEMENT_ID,
            imageUrl: "https://example.com/cover.png",
            userId: "user-1",
        });
        const detailUpload = await mediaService.addReferenceMedia({
            elementId: ELEMENT_ID,
            imageUrl: "https://example.com/detail.png",
            userId: "user-1",
        });

        await mediaService.removeReferenceMedia({
            elementId: ELEMENT_ID,
            mediaId: coverUpload.media.id,
            userId: "user-1",
        });

        const relations = await repo.findByElement(ELEMENT_ID);
        assert.equal(relations.length, 1);
        assert.equal(relations[0].media_id, detailUpload.media.id);
        assert.equal(relations[0].is_primary, false, "Remaining image must NOT be auto-promoted to Cover");

        const detail = await elementService.getElementById(ELEMENT_ID);
        assert.equal(detail.primary_media_url, null, "primary_media_url must be null");
        assert.equal(detail.reference_images_count, 1, "Remaining count is 1");

        const list = await elementService.listProjectElements(PROJECT_ID);
        assert.equal(list[0].primary_media_url, null, "List primary_media_url must be null");
        assert.equal(list[0].reference_images_count, 1, "List count is 1");
    });

    it("6. Detail and list reads resolve Cover and counts strictly from canonical element_media", async () => {
        await mediaService.addReferenceMedia({
            elementId: ELEMENT_ID,
            imageUrl: "https://example.com/img1.png",
            userId: "user-1",
        });
        await mediaService.addReferenceMedia({
            elementId: ELEMENT_ID,
            imageUrl: "https://example.com/img2.png",
            userId: "user-1",
        });
        await mediaService.addReferenceMedia({
            elementId: ELEMENT_ID,
            imageUrl: "https://example.com/img3.png",
            userId: "user-1",
        });

        const detail = await elementService.getElementById(ELEMENT_ID);
        assert.equal(detail.primary_media_url, "https://example.com/img1.png");
        assert.equal(detail.reference_images_count, 3);
        assert.equal(detail.source_images_count, 3);
        assert.deepEqual(detail.reference_images, [
            "https://example.com/img1.png",
            "https://example.com/img2.png",
            "https://example.com/img3.png",
        ]);

        const list = await elementService.listProjectElements(PROJECT_ID);
        assert.equal(list.length, 1);
        assert.equal(list[0].primary_media_url, "https://example.com/img1.png");
        assert.equal(list[0].reference_images_count, 3);
        assert.equal(list[0].source_images_count, 3);
    });

    it("7. Gracefully handles database 23505 unique constraint race without failing", async () => {
        const customRepo = new ElementMediaRepository();
        customRepo.client = () => ({
            from: () => ({}),
            rpc: async () => ({
                data: null,
                error: { code: "23505", message: "duplicate key value violates unique constraint idx_element_media_single_primary" },
            }),
        });

        const claimed = await customRepo.setPrimaryMediaIfNone(ELEMENT_ID, "m-concurrent-loser");
        assert.equal(claimed, false, "Must return false without throwing 23505 error");
    });
});
}

// ─── Source: elementMaxMediaLimitBoundary.test.js ───
{
describe("Element Maximum 6 Reference Media Boundary & Enforcement (element_media)", () => {
    let repo;
    let mediaStore;
    let elementsStore;
    let mockDb;
    let mediaService;
    let elementService;

    const ELEMENT_ID = "00000000-0000-0000-0000-000000000001";
    const PROJECT_ID = "proj-limit-1";

    beforeEach(() => {
        ElementMediaRepository.enableTestMemoryFallback();
        ElementMediaRepository.clearMemory();

        repo = new ElementMediaRepository();
        mediaStore = [];
        elementsStore = [
            {
                id: ELEMENT_ID,
                workflow_id: null,
                project_id: PROJECT_ID,
                user_id: "user-limit",
                primary_media_id: null,
                name: "Limited Relic",
                description: "An element that can hold at most 6 reference images",
                create_time: new Date().toISOString(),
            },
        ];

        mockDb = {
            elements: {
                resolveRecord: async (id) => elementsStore.find((e) => e.id === id || e.workflow_id === id) || null,
                findById: async (id) => elementsStore.find((e) => e.id === id) || null,
                findByProject: async (projectId) => elementsStore.filter((e) => e.project_id === projectId),
                list: async ({ projectId }) => elementsStore.filter((e) => !projectId || e.project_id === projectId),
                update: async (id, patch) => {
                    const elem = elementsStore.find((e) => e.id === id);
                    if (elem) Object.assign(elem, patch);
                    return elem;
                },
            },
            media: {
                createMedia: async (payload) => {
                    const row = { id: `m-${mediaStore.length + 1}`, status: "success", user_id: "user-limit", ...payload };
                    mediaStore.push(row);
                    return row;
                },
                findById: async (id) => mediaStore.find((item) => item.id === id) || null,
                deleteById: async (id) => {
                    const idx = mediaStore.findIndex((item) => item.id === id);
                    if (idx !== -1) mediaStore.splice(idx, 1);
                },
            },
            elementMedia: repo,
        };

        const mockUploadService = {
            upload: async ({ files, policy, userId }) => {
                const uploaded = files.map((f, idx) => ({
                    url: typeof f === "string" ? f : `https://example.com/upload-${idx + 1}.png`,
                    storageKey: `${userId}/${policy?.storageFolder || "element-references"}/upload-${idx + 1}.png`,
                }));
                return { uploaded, files: uploaded };
            },
            discard: async () => {},
        };

        mediaService = new ElementMediaService({
            db: mockDb,
            storageService: {},
            mediaUploadService: mockUploadService,
            assertOwns: async (resourceType, id, uId) => {
                if (!uId || uId === "anonymous") {
                    throw new CrudServiceError("Authentication required", { statusCode: 401, errorCode: "UNAUTHORIZED" });
                }
                if (resourceType === "element") {
                    const elem = elementsStore.find((e) => e.id === id || e.workflow_id === id);
                    if (!elem || (elem.user_id && elem.user_id !== uId)) {
                        throw new CrudServiceError("Not found", { statusCode: 404, errorCode: "NOT_FOUND" });
                    }
                    return elem;
                }
                if (resourceType === "media") {
                    const m = mediaStore.find((item) => item.id === id);
                    if (!m || (m.user_id && m.user_id !== uId)) {
                        throw new CrudServiceError("Not found", { statusCode: 404, errorCode: "NOT_FOUND" });
                    }
                    return m;
                }
                throw new CrudServiceError("Not found", { statusCode: 404, errorCode: "NOT_FOUND" });
            },
        });
        elementService = new ElementService({ db: mockDb, mediaService, assertOwns: async () => true });
    });

    afterEach(() => {
        ElementMediaRepository.disableTestMemoryFallback();
    });

    it("1. Allows adding up to 6 reference images, but rejects the 7th image with 400 LIMIT_EXCEEDED", async () => {
        for (let i = 1; i <= 6; i++) {
            const res = await mediaService.addReferenceMedia({
                elementId: ELEMENT_ID,
                imageUrl: `https://example.com/ref-${i}.png`,
                userId: "user-limit",
            });
            assert.equal(res.ok, true, `Image ${i} should be successfully added`);
        }

        const linkedBefore = await repo.findByElement(ELEMENT_ID);
        assert.equal(linkedBefore.length, 6, "Element should have exactly 6 reference images");

        await assert.rejects(
            async () => {
                await mediaService.addReferenceMedia({
                    elementId: ELEMENT_ID,
                    imageUrl: "https://example.com/ref-7.png",
                    userId: "user-limit",
                });
            },
            (err) => {
                assert.equal(err.statusCode, 400, "Should return HTTP 400");
                assert.equal(err.errorCode, "LIMIT_EXCEEDED", "Error code should be LIMIT_EXCEEDED");
                assert.match(err.message, /Maximum 6 reference images allowed/i);
                return true;
            }
        );

        const linkedAfter = await repo.findByElement(ELEMENT_ID);
        assert.equal(linkedAfter.length, 6, "Count must remain 6; 7th image must not be inserted");
    });

    it("1b. Quota default regression: the 7th existing mediaId attached to an Element is rejected (LIMIT_EXCEEDED)", async () => {
        for (let i = 1; i <= 6; i++) {
            const m = {
                id: `m-existing-${i}`,
                status: "success",
                url: `https://example.com/existing-${i}.png`,
                user_id: "user-limit",
                project_id: PROJECT_ID,
            };
            mediaStore.push(m);

            const res = await mediaService.addReferenceMedia({
                elementId: ELEMENT_ID,
                mediaId: m.id,
                userId: "user-limit",
                projectId: PROJECT_ID,
            });
            assert.equal(res.ok, true, `Existing media ${i} should attach successfully`);
        }

        const linkedBefore = await repo.findByElement(ELEMENT_ID);
        assert.equal(linkedBefore.length, 6, "Element should have exactly 6 reference media links");

        const m7 = {
            id: "m-existing-7",
            status: "success",
            url: "https://example.com/existing-7.png",
            user_id: "user-limit",
            project_id: PROJECT_ID,
        };
        mediaStore.push(m7);

        await assert.rejects(
            async () => {
                await mediaService.addReferenceMedia({
                    elementId: ELEMENT_ID,
                    mediaId: m7.id,
                    userId: "user-limit",
                    projectId: PROJECT_ID,
                });
            },
            (err) => {
                assert.equal(err.statusCode, 400, "Should return HTTP 400");
                assert.equal(err.errorCode, "LIMIT_EXCEEDED", "Error code should be LIMIT_EXCEEDED");
                assert.match(err.message, /Maximum 6 reference images allowed/i);
                return true;
            }
        );

        const linkedAfter = await repo.findByElement(ELEMENT_ID);
        assert.equal(linkedAfter.length, 6, "Count must remain strictly 6; 7th existing mediaId must not be linked");
    });

    it("2. Removing an image when at 6 allows adding a new 6th image again", async () => {
        const addedIds = [];
        for (let i = 1; i <= 6; i++) {
            const res = await mediaService.addReferenceMedia({
                elementId: ELEMENT_ID,
                imageUrl: `https://example.com/ref-${i}.png`,
                userId: "user-limit",
            });
            addedIds.push(res.media.id);
        }

        await mediaService.removeReferenceMedia({
            elementId: ELEMENT_ID,
            mediaId: addedIds[1],
            userId: "user-limit",
        });

        const afterDelete = await repo.findByElement(ELEMENT_ID);
        assert.equal(afterDelete.length, 5, "Count should be 5 after removing one");

        const res = await mediaService.addReferenceMedia({
            elementId: ELEMENT_ID,
            imageUrl: "https://example.com/ref-replacement.png",
            userId: "user-limit",
        });
        assert.equal(res.ok, true);

        const afterReAdd = await repo.findByElement(ELEMENT_ID);
        assert.equal(afterReAdd.length, 6, "Count should be back to 6");
    });

    it("4. assertUploadAllowed passes when slots remain, providing accurate capacity metrics", async () => {
        const capacity = await mediaService.assertUploadAllowed({
            elementId: ELEMENT_ID,
            userId: "user-limit",
        });

        assert.equal(capacity.allowed, true);
        assert.equal(capacity.currentCount, 0);
        assert.equal(capacity.maxAllowed, 6);
        assert.equal(capacity.remainingSlots, 6);
        assert.equal(capacity.elementId, ELEMENT_ID);
    });

    it("5. assertUploadAllowed rejects with 400 LIMIT_EXCEEDED before upload when element is full", async () => {
        for (let i = 1; i <= 6; i++) {
            await mediaService.addReferenceMedia({
                elementId: ELEMENT_ID,
                imageUrl: `https://example.com/img-${i}.png`,
                userId: "user-limit",
            });
        }

        await assert.rejects(
            async () => {
                await mediaService.assertUploadAllowed({
                    elementId: ELEMENT_ID,
                    userId: "user-limit",
                });
            },
            (err) => {
                assert.equal(err.statusCode, 400);
                assert.equal(err.errorCode, "LIMIT_EXCEEDED");
                assert.match(err.message, /Maximum 6 reference images allowed/i);
                assert.equal(err.details?.currentCount, 6);
                assert.equal(err.details?.remainingSlots, 0);
                return true;
            }
        );
    });

    it("6. assertUploadAllowed returns 404 for cross-tenant access to prevent enumeration", async () => {
        elementsStore[0].user_id = "user-limit";

        await assert.rejects(
            async () => {
                await mediaService.assertUploadAllowed({
                    elementId: ELEMENT_ID,
                    userId: "attacker-user-id",
                });
            },
            (err) => {
                assert.equal(err.statusCode, 404, "Cross-tenant access must return 404");
                assert.equal(err.errorCode, "NOT_FOUND");
                return true;
            }
        );
    });

    it("7. Respects dynamic ELEMENT_MAX_MEDIA from process.env", async () => {
        const origEnv = process.env.ELEMENT_MAX_MEDIA;
        process.env.ELEMENT_MAX_MEDIA = "3";

        try {
            for (let i = 1; i <= 3; i++) {
                await mediaService.addReferenceMedia({
                    elementId: ELEMENT_ID,
                    imageUrl: `https://example.com/dyn-${i}.png`,
                    userId: "user-limit",
                });
            }

            await assert.rejects(
                async () => {
                    await mediaService.assertUploadAllowed({
                        elementId: ELEMENT_ID,
                        userId: "user-limit",
                    });
                },
                (err) => {
                    assert.equal(err.statusCode, 400);
                    assert.equal(err.errorCode, "LIMIT_EXCEEDED");
                    assert.match(err.message, /Maximum 3 reference images allowed/i);
                    assert.equal(err.details?.maxAllowed, 3);
                    return true;
                }
            );
        } finally {
            if (origEnv !== undefined) {
                process.env.ELEMENT_MAX_MEDIA = origEnv;
            } else {
                delete process.env.ELEMENT_MAX_MEDIA;
            }
        }
    });

    it("8. Protects against concurrent uploads: simultaneous additions at max-1 allow only one to succeed", async () => {
        for (let i = 1; i <= 5; i++) {
            await mediaService.addReferenceMedia({
                elementId: ELEMENT_ID,
                imageUrl: `https://example.com/concurrent-base-${i}.png`,
                userId: "user-limit",
            });
        }

        const beforeConcurrent = await repo.findByElement(ELEMENT_ID);
        assert.equal(beforeConcurrent.length, 5);

        const results = await Promise.allSettled([
            mediaService.addReferenceMedia({
                elementId: ELEMENT_ID,
                imageUrl: "https://example.com/race-1.png",
                userId: "user-limit",
            }),
            mediaService.addReferenceMedia({
                elementId: ELEMENT_ID,
                imageUrl: "https://example.com/race-2.png",
                userId: "user-limit",
            }),
        ]);

        const fulfilled = results.filter((r) => r.status === "fulfilled");
        const rejected = results.filter((r) => r.status === "rejected");

        assert.equal(fulfilled.length, 1, "Exactly one concurrent upload must succeed");
        assert.equal(rejected.length, 1, "The second concurrent upload must be rejected");
        assert.equal(rejected[0].reason?.statusCode, 400);
        assert.equal(rejected[0].reason?.errorCode, "LIMIT_EXCEEDED");

        const afterConcurrent = await repo.findByElement(ELEMENT_ID);
        assert.equal(afterConcurrent.length, 6, "Repository must never exceed 6 images under concurrency");
    });

    it("9. preUploadElementCapacityGuard middleware passes next() when element has slots", async () => {
        const guard = createPreUploadElementCapacityGuard(mediaService);
        let nextCalled = false;
        const mockReq = {
            params: { id: ELEMENT_ID },
            user: { id: "user-limit" },
        };
        const mockRes = {
            status: () => mockRes,
            json: () => mockRes,
        };

        await guard(mockReq, mockRes, () => {
            nextCalled = true;
        });

        assert.equal(nextCalled, true, "next() must be called when slots are available");
    });

    it("10. preUploadElementCapacityGuard middleware rejects with 400 and halts pipeline before multer when full", async () => {
        for (let i = 1; i <= 6; i++) {
            await mediaService.addReferenceMedia({
                elementId: ELEMENT_ID,
                imageUrl: `https://example.com/guard-${i}.png`,
                userId: "user-limit",
            });
        }

        const guard = createPreUploadElementCapacityGuard(mediaService);
        let nextCalled = false;
        let responseStatus = null;
        let responseJson = null;

        const mockReq = {
            params: { id: ELEMENT_ID },
            user: { id: "user-limit" },
        };
        const mockRes = {
            status: (code) => {
                responseStatus = code;
                return mockRes;
            },
            json: (body) => {
                responseJson = body;
                return mockRes;
            },
        };

        await guard(mockReq, mockRes, () => {
            nextCalled = true;
        });

        assert.equal(nextCalled, false, "next() MUST NOT be called when limit is exceeded (protecting Multer)");
        assert.equal(responseStatus, 400, "Response status must be 400");
        assert.equal(responseJson.code, "LIMIT_EXCEEDED");
        assert.match(responseJson.message, /Maximum 6 reference images allowed/i);
    });

    it("11. preUploadElementCapacityGuard middleware returns 404 for cross-tenant access without calling next()", async () => {
        elementsStore[0].user_id = "user-limit";

        const guard = createPreUploadElementCapacityGuard(mediaService);
        let nextCalled = false;
        let responseStatus = null;

        const mockReq = {
            params: { id: ELEMENT_ID },
            user: { id: "attacker-user" },
        };
        const mockRes = {
            status: (code) => {
                responseStatus = code;
                return mockRes;
            },
            json: () => mockRes,
        };

        await guard(mockReq, mockRes, () => {
            nextCalled = true;
        });

        assert.equal(nextCalled, false, "next() must not be called on unauthorized upload");
        assert.equal(responseStatus, 404, "Cross-tenant access must return 404 before file stream");
    });

    it("12. preUploadElementCapacityGuard ignores req.body.userId and rejects unauthenticated request with 401", async () => {
        const guard = createPreUploadElementCapacityGuard(mediaService);
        let nextCalled = false;
        let responseStatus = null;
        let responseJson = null;

        const mockReq = {
            params: { id: ELEMENT_ID },
            body: { userId: "user-limit" },
            user: null,
        };
        const mockRes = {
            status: (code) => {
                responseStatus = code;
                return mockRes;
            },
            json: (body) => {
                responseJson = body;
                return mockRes;
            },
        };

        await guard(mockReq, mockRes, () => {
            nextCalled = true;
        });

        assert.equal(nextCalled, false, "next() must not be called when unauthenticated");
        assert.equal(responseStatus, 401, "Must reject with 401 UNAUTHORIZED");
        assert.equal(responseJson.code, "UNAUTHORIZED");
    });
});
}

// ─── T2: ElementMediaRepository Shared Contract Tests ───
{
describe("ElementMediaRepository — Pinned Shared Contract & RPC Protocol", () => {
    afterEach(() => {
        ElementMediaRepository.disableTestMemoryFallback();
    });

    it("exposes all 10 shared-contract methods and enforces production fail-closed memory guard", () => {
        const repo = new ElementMediaRepository();
        for (const method of [
            "findByElement",
            "findByElementIds",
            "findByMedia",
            "getPrimaryMedia",
            "attachMedia",
            "setPrimaryMedia",
            "setPrimaryMediaIfNone",
            "clearPrimaryMedia",
            "unlinkAndReapOrphan",
            "countLinksForMedia",
        ]) {
            assert.equal(typeof repo[method], "function", `ElementMediaRepository.${method} must be a function`);
        }

        const origEnv = process.env.NODE_ENV;
        try {
            process.env.NODE_ENV = "production";
            assert.throws(() => ElementMediaRepository.enableTestMemoryFallback(), /prohibited outside NODE_ENV=test/);
        } finally {
            process.env.NODE_ENV = origEnv || "test";
        }
    });

    it("invokes exact T1 Postgres RPCs (attach, setPrimary, setPrimaryIfNone, unlinkAndReapOrphan) and syncs clearPrimaryMedia", async () => {
        const rpcCalls = [];
        const updateCalls = [];
        const mockClient = {
            rpc: async (fnName, params) => {
                rpcCalls.push({ fnName, params });
                if (fnName === "attach_element_media") {
                    return {
                        data: {
                            element_id: params.p_element_id,
                            media_id: params.p_media_id,
                            role: params.p_role,
                            is_primary: true,
                            current_count: 1,
                            max_allowed: params.p_max_allowed,
                            is_existing: false,
                        },
                        error: null,
                    };
                }
                if (fnName === "set_element_primary_media") {
                    return {
                        data: { element_id: params.p_element_id, media_id: params.p_media_id, is_primary: true },
                        error: null,
                    };
                }
                if (fnName === "set_element_primary_media_if_none") {
                    return {
                        data: { element_id: params.p_element_id, media_id: params.p_media_id, is_primary: true, established: true },
                        error: null,
                    };
                }
                if (fnName === "unlink_element_media_and_reap_orphan") {
                    return {
                        data: {
                            unlinked: true,
                            is_orphan: false,
                            storage_url: null,
                            remaining_links: 1,
                            was_primary: true,
                        },
                        error: null,
                    };
                }
                return { data: null, error: null };
            },
            from: (table) => ({
                update: (patch) => {
                    updateCalls.push({ table, patch });
                    const chain = {
                        eq: () => chain,
                        then: (resolve) => resolve({ error: null }),
                    };
                    return chain;
                },
                select: () => ({
                    eq: () => ({
                        order: async () => ({
                            data: [
                                {
                                    id: "elink-1",
                                    element_id: "elem-1",
                                    media_id: "media-1",
                                    role: "detail",
                                    is_primary: true,
                                    metadata: {},
                                    created_at: "2026-12-04T00:00:00Z",
                                    media: { id: "media-1", url: "https://storage.test/elem-1.png", status: "success", metadata: { width: 512, height: 512 } },
                                },
                            ],
                            error: null,
                        }),
                        eq: () => ({
                            limit: () => ({
                                maybeSingle: async () => ({
                                    data: {
                                        id: "elink-1",
                                        element_id: "elem-1",
                                        media_id: "media-1",
                                        role: "detail",
                                        is_primary: true,
                                        metadata: {},
                                        created_at: "2026-12-04T00:00:00Z",
                                        media: { id: "media-1", url: "https://storage.test/elem-1.png", status: "success", metadata: { width: 512, height: 512 } },
                                    },
                                    error: null,
                                }),
                            }),
                        }),
                        then: (resolve) => resolve({ count: 3, error: null }),
                    }),
                    in: () => ({
                        order: async () => ({
                            data: [
                                {
                                    id: "elink-1",
                                    element_id: "elem-1",
                                    media_id: "media-1",
                                    role: "detail",
                                    is_primary: true,
                                    metadata: {},
                                    created_at: "2026-12-04T00:00:00Z",
                                    media: { id: "media-1", url: "https://storage.test/elem-1.png", status: "success", metadata: { width: 512, height: 512 } },
                                },
                            ],
                            error: null,
                        }),
                    }),
                }),
            }),
        };

        const repo = new ElementMediaRepository();
        repo.client = () => mockClient;

        const attached = await repo.attachMedia({
            elementId: "elem-1",
            mediaId: "media-1",
            role: "detail",
            maxAllowed: 6,
            autoPrimary: true,
        });
        assert.equal(attached.is_primary, true);
        assert.deepEqual(rpcCalls[0], {
            fnName: "attach_element_media",
            params: {
                p_element_id: "elem-1",
                p_media_id: "media-1",
                p_role: "detail",
                p_max_allowed: 6,
                p_auto_primary: true,
            },
        });

        const primaryRes = await repo.setPrimaryMedia("elem-1", "media-1");
        assert.equal(primaryRes.is_primary, true);
        assert.equal(rpcCalls[1].fnName, "set_element_primary_media");

        const claimed = await repo.setPrimaryMediaIfNone("elem-1", "media-2");
        assert.equal(claimed, true);
        assert.equal(rpcCalls[2].fnName, "set_element_primary_media_if_none");

        await repo.clearPrimaryMedia("elem-1");
        assert.ok(updateCalls.some((u) => u.table === "element_media" && u.patch.is_primary === false));
        assert.equal(updateCalls.some((u) => u.table === "element"), false, "Must not write dropped element.primary_media_id");

        const reaped = await repo.unlinkAndReapOrphan("elem-1", "media-1", null);
        assert.equal(reaped.unlinked, true);
        assert.equal(reaped.is_orphan, false);
        assert.equal(reaped.storage_url, null);
        assert.equal(reaped.remaining_links, 1);
        assert.equal(rpcCalls[3].fnName, "unlink_element_media_and_reap_orphan");

        const rows = await repo.findByElement("elem-1");
        assert.equal(rows.length, 1);
        assert.equal(rows[0].element_id, "elem-1");
        assert.equal(rows[0].width, 512);

        const batch = await repo.findByElementIds(["elem-1"]);
        assert.equal(batch.length, 1);

        const primary = await repo.getPrimaryMedia("elem-1");
        assert.equal(primary.url, "https://storage.test/elem-1.png");

        const count = await repo.countLinksForMedia("media-1");
        assert.equal(count, 3);
    });

    it("fails closed with 503 when T1 RPC is missing (42883)", async () => {
        const repo = new ElementMediaRepository();
        repo.client = () => ({
            from: () => ({}),
            rpc: async () => ({ data: null, error: { code: "42883", message: "function attach_element_media does not exist" } }),
        });

        await assert.rejects(
            () => repo.attachMedia({ elementId: "elem-1", mediaId: "media-1", role: "detail" }),
            (err) => err.statusCode === 503 && err.code === "ATTACH_RPC_UNAVAILABLE"
        );

        await assert.rejects(
            () => repo.unlinkAndReapOrphan("elem-1", "media-1"),
            (err) => err.statusCode === 503 && err.code === "RPC_UNAVAILABLE"
        );
    });
});
}
