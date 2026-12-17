import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
    CharacterMediaService,
    CharacterMediaRepository,
    ElementMediaService,
    ElementService,
    ElementMediaRepository,
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
    AssetMediaRepository,
    configureMedia,
    getMediaRepository,
    formatCharacterMediaItem,
    resolveCharacterSheetMedia,
} from "#media/tools";
import { CHARACTER_MAX_DETAIL_MEDIA } from "../../../src/systems/media/internal/characters/services/CharacterMediaService.js";
import { CharacterGenerationService } from "../../../src/systems/media/internal/characters/services/CharacterGenerationService.js";
import { CrudServiceError } from "#shared";
import { WorkflowDispatchService } from "#generation/tools";
import { createWorkflowEngine } from "#workflow-engine/tools";
import { supabase } from "#shared/db/supabase.js";
import { configureOwnershipResolvers } from "#identity/tools";
import { createOwnershipResolvers } from "../../../src/container.js";
const setDb = (targetDb) => configureOwnershipResolvers(createOwnershipResolvers(targetDb));

// ─── Source: characterMediaServiceMigrated.test.js ───
{
process.env.NODE_ENV = "test";


describe("CharacterMediaService — Standalone character_media & OwnershipService (Ticket #8)", () => {
    let mockDb;
    let mockStorageService;
    let mockUploadService;
    let charactersStore;
    let mediaStore;
    let charMediaStore;
    let uploadCalls;
    let discardCalls;
    let storageDeleteCalls;
    let service;

    const CHARACTER_ID = "00000000-0000-0000-0000-000000000001";
    const PROJECT_ID = "00000000-0000-0000-0000-000000000100";
    const USER_ID = "user-char-1";

    const mockAssertOwns = async (resourceType, id, userId) => {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", { statusCode: 401, errorCode: "UNAUTHORIZED" });
        }
        if (resourceType === "character") {
            const c = charactersStore.find((char) => char.id === id || char.workflow_id === id);
            if (!c || c.user_id !== userId) {
                throw new CrudServiceError("Character not found", { statusCode: 404, errorCode: "NOT_FOUND" });
            }
            return c;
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
        charactersStore = [
            {
                id: CHARACTER_ID,
                workflow_id: null,
                project_id: PROJECT_ID,
                user_id: USER_ID,
                primary_media_id: null,
                status: "draft",
            },
        ];
        mediaStore = [];
        charMediaStore = [];
        uploadCalls = [];
        discardCalls = [];
        storageDeleteCalls = [];

        mockDb = {
            characters: {
                findByCharacterId: async (id) =>
                    charactersStore.find((char) => char.id === id || char.workflow_id === id) || null,
                findById: async (id) =>
                    charactersStore.find((char) => char.id === id || char.workflow_id === id) || null,
                updateCharacterFields: async (id, fields) => {
                    const c = charactersStore.find((char) => char.id === id || char.workflow_id === id);
                    if (c) Object.assign(c, fields);
                    return c;
                },
            },
            media: {
                findById: async (id) => mediaStore.find((m) => m.id === id) || null,
                createMedia: async (payload) => {
                    const row = {
                        id: `00000000-0000-0000-0000-00000000009${mediaStore.length + 1}`,
                        status: "success",
                        user_id: USER_ID,
                        ...payload,
                    };
                    mediaStore.push(row);
                    return row;
                },
                deleteById: async (mediaId) => {
                    const idx = mediaStore.findIndex((m) => m.id === mediaId);
                    if (idx !== -1) mediaStore.splice(idx, 1);
                    return true;
                },
            },
            characterMedia: {
                findByCharacter: async (charId) => charMediaStore.filter((cm) => cm.character_id === charId),
                findByMedia: async (mediaId) => charMediaStore.filter((cm) => cm.media_id === mediaId),
                getLatestSheetMedia: async (charId) => {
                    const sheets = charMediaStore
                        .filter((cm) => cm.character_id === charId && cm.role === "sheet")
                        .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));
                    return sheets[0] || null;
                },
                attachMedia: async ({ characterId, mediaId, role = "detail", maxAllowed = null }) => {
                    const existing = charMediaStore.find(
                        (cm) => cm.character_id === characterId && cm.media_id === mediaId
                    );
                    if (existing) {
                        if (role === "sheet") {
                            existing.role = "sheet";
                            existing.created_at = new Date().toISOString();
                        }
                        return { ...existing, is_existing: true };
                    }
                    const currentRoleLinks = charMediaStore.filter(
                        (cm) => cm.character_id === characterId && cm.role === role
                    );
                    if (maxAllowed !== null && currentRoleLinks.length >= maxAllowed) {
                        const err = new Error(`character_media_quota_exceeded: maximum ${maxAllowed} ${role} images allowed`);
                        err.code = "P0001";
                        throw err;
                    }
                    const link = {
                        character_id: characterId,
                        media_id: mediaId,
                        role,
                        created_at: new Date().toISOString(),
                        is_existing: false,
                    };
                    charMediaStore.push(link);
                    return link;
                },
                unlinkAndReapOrphan: async (charId, mediaId, role = null) => {
                    const idx = charMediaStore.findIndex(
                        (cm) => cm.character_id === charId && cm.media_id === mediaId && (!role || cm.role === role)
                    );
                    if (idx === -1) return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: 0 };
                    charMediaStore.splice(idx, 1);
                    const remaining = charMediaStore.filter((cm) => cm.media_id === mediaId).length;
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
                    };
                },
            },
        };

        mockStorageService = {
            deleteByUrl: async (url) => {
                storageDeleteCalls.push(url);
                return true;
            },
        };

        mockUploadService = {
            upload: async ({ files, policy, maxFiles, userId, folder }) => {
                uploadCalls.push({ files, policy, maxFiles, userId, folder });
                const uploaded = files.map((f, idx) => {
                    const targetFolder = policy.storageFolder || "character-details";
                    return {
                        url: `https://storage.example.com/${userId}/${targetFolder}/file-${Date.now()}-${idx + 1}.webp`,
                        storageKey: `${userId}/${targetFolder}/file-${Date.now()}-${idx + 1}.webp`,
                        mimeType: "image/webp",
                        size: 1024,
                        type: "image",
                        width: 1344,
                        height: 768,
                        ratio: "16:9",
                        format: "webp",
                        durationSec: 0,
                        originalName: typeof f === "object" ? f.originalname || f.name : "file.png",
                    };
                });
                return { uploaded };
            },
            discard: async (keys) => {
                discardCalls.push(keys);
                return { discardedCount: keys.length, failures: [] };
            },
        };

        service = new CharacterMediaService({
            db: mockDb,
            storageService: mockStorageService,
            mediaUploadService: mockUploadService,
            assertOwns: mockAssertOwns,
        });
    });

    describe("1. Detail Media Quota & Attachment (CHARACTER_MAX_DETAIL_MEDIA = 5)", () => {
        it("6th NEW detail -> LIMIT_EXCEEDED (storage not touched)", async () => {
            for (let i = 1; i <= 5; i++) {
                charMediaStore.push({
                    character_id: CHARACTER_ID,
                    media_id: `m-detail-${i}`,
                    role: "detail",
                    is_primary: false,
                });
            }

            await assert.rejects(
                () => service.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("new-detail-6"), originalname: "6.png", mimetype: "image/png" },
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err instanceof CrudServiceError && err.statusCode === 400 && err.errorCode === "LIMIT_EXCEEDED"
            );

            assert.equal(uploadCalls.length, 0, "Storage upload must not be touched when capacity is full");
            assert.equal(discardCalls.length, 0, "No storage to discard");
        });

        it("6th existing mediaId -> LIMIT_EXCEEDED", async () => {
            for (let i = 1; i <= 5; i++) {
                charMediaStore.push({
                    character_id: CHARACTER_ID,
                    media_id: `m-detail-${i}`,
                    role: "detail",
                    is_primary: false,
                });
            }

            const existingMedia = {
                id: "00000000-0000-0000-0000-000000000006",
                url: "https://storage.example.com/existing-6.png",
                user_id: USER_ID,
                project_id: PROJECT_ID,
            };
            mediaStore.push(existingMedia);

            await assert.rejects(
                () => service.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    mediaId: existingMedia.id,
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err instanceof CrudServiceError && err.statusCode === 400 && err.errorCode === "LIMIT_EXCEEDED"
            );
        });

        it("character with 7 existing details: existing kept, new attach rejected", async () => {
            for (let i = 1; i <= 7; i++) {
                const m = {
                    id: `m-existing-${i}`,
                    url: `https://storage.example.com/detail-${i}.png`,
                    user_id: USER_ID,
                    project_id: PROJECT_ID,
                };
                mediaStore.push(m);
                charMediaStore.push({
                    character_id: CHARACTER_ID,
                    media_id: m.id,
                    role: "detail",
                    is_primary: false,
                });
            }

            const current = charMediaStore.filter((cm) => cm.character_id === CHARACTER_ID && cm.role === "detail");
            assert.equal(current.length, 7, "Existing 7 details must be kept without truncation");

            await assert.rejects(
                () => service.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("new-detail-8"), originalname: "8.png", mimetype: "image/png" },
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err instanceof CrudServiceError && err.statusCode === 400 && err.errorCode === "LIMIT_EXCEEDED"
            );

            assert.equal(uploadCalls.length, 0, "Upload must not be called");
            assert.equal(charMediaStore.filter((cm) => cm.character_id === CHARACTER_ID && cm.role === "detail").length, 7);
        });

        it("atomic maxAllowed = 5 enforced by characterMedia.attachMedia RPC (even if pre-check sees fewer) and rolls back uploaded file", async () => {
            for (let i = 1; i <= 5; i++) {
                charMediaStore.push({
                    character_id: CHARACTER_ID,
                    media_id: `m-detail-${i}`,
                    role: "detail",
                    is_primary: false,
                });
            }
            mockDb.characterMedia.findByCharacter = async () => charMediaStore.slice(0, 4);

            await assert.rejects(
                () => service.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("race-detail"), originalname: "race.png" },
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err instanceof CrudServiceError && err.statusCode === 400 && err.errorCode === "LIMIT_EXCEEDED"
            );

            assert.equal(mediaStore.length, 0, "Created media row must be deleted on quota race rollback");
            assert.equal(discardCalls.length, 1, "Uploaded storage must be discarded on quota race rollback");
        });
    });

    describe("2. Rollback Integrity & Mid-Way Failures", () => {
        it("attach failure mid-way rolls back media row and discards uploaded storage", async () => {
            mockDb.characterMedia.attachMedia = async () => {
                throw new CrudServiceError("Simulated DB attachment failure", { statusCode: 500 });
            };

            await assert.rejects(
                () => service.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("payload") },
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err.statusCode === 500
            );

            assert.equal(mediaStore.length, 0, "Created media row must be rolled back");
            assert.equal(charMediaStore.length, 0, "No link must remain");
            assert.ok(discardCalls.length > 0, "Uploaded storage must be discarded on rollback");
        });

        it("pre-existing mediaId never deleted on failure", async () => {
            const preExistingMedia = {
                id: "00000000-0000-0000-0000-000000000055",
                url: "https://storage.example.com/pre-existing.png",
                user_id: USER_ID,
                project_id: PROJECT_ID,
            };
            mediaStore.push(preExistingMedia);

            mockDb.characterMedia.attachMedia = async () => {
                throw new CrudServiceError("Simulated mid-way failure", { statusCode: 500 });
            };

            await assert.rejects(
                () => service.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    mediaId: preExistingMedia.id,
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err.statusCode === 500
            );

            assert.ok(mediaStore.find((m) => m.id === preExistingMedia.id), "Pre-existing media row must NEVER be deleted");
            assert.equal(discardCalls.length, 0, "Pre-existing media storage must NEVER be discarded");
        });
    });

    describe("3. Security & Tenant Isolation", () => {
        it("cross-tenant mediaId and characterId -> 404", async () => {
            await assert.rejects(
                () => service.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("data") },
                    userId: "attacker-user",
                    projectId: PROJECT_ID,
                }),
                (err) => err.statusCode === 404 && err.errorCode === "NOT_FOUND"
            );

            const foreignMedia = {
                id: "00000000-0000-0000-0000-000000000404",
                url: "https://storage.example.com/foreign.png",
                user_id: "other-user",
                project_id: PROJECT_ID,
            };
            mediaStore.push(foreignMedia);

            await assert.rejects(
                () => service.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    mediaId: foreignMedia.id,
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err.statusCode === 404
            );
        });

        it("unauthenticated / 'anonymous' -> 401", async () => {
            for (const badUser of [null, undefined, "", "anonymous"]) {
                await assert.rejects(
                    () => service.uploadDetailMedia({
                        characterId: CHARACTER_ID,
                        file: { buffer: Buffer.from("data") },
                        userId: badUser,
                        projectId: PROJECT_ID,
                    }),
                    (err) => err.statusCode === 401 && err.errorCode === "UNAUTHORIZED"
                );

                await assert.rejects(
                    () => service.uploadSheetMedia({
                        characterId: CHARACTER_ID,
                        file: { buffer: Buffer.from("data") },
                        userId: badUser,
                        projectId: PROJECT_ID,
                    }),
                    (err) => err.statusCode === 401 && err.errorCode === "UNAUTHORIZED"
                );
            }
        });

        it("cross-project projectId mismatch -> 404 on uploadSheetMedia and uploadDetailMedia", async () => {
            await assert.rejects(
                () => service.uploadSheetMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("data") },
                    userId: USER_ID,
                    projectId: "foreign-project-id",
                }),
                (err) => err.statusCode === 404 && err.errorCode === "NOT_FOUND"
            );

            await assert.rejects(
                () => service.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("data") },
                    userId: USER_ID,
                    projectId: "foreign-project-id",
                }),
                (err) => err.statusCode === 404 && err.errorCode === "NOT_FOUND"
            );
        });
    });

    describe("4. Storage Policy & Pure Role Media Canonical Behavior", () => {
        it("client folder override ignored (stays character-sheets / character-details)", async () => {
            await service.uploadDetailMedia({
                characterId: CHARACTER_ID,
                file: { buffer: Buffer.from("detail-data"), originalname: "detail.png" },
                folder: "malicious-folder-override",
                userId: USER_ID,
                projectId: PROJECT_ID,
            });

            assert.equal(uploadCalls[0].policy.storageFolder, "character-details");
            assert.ok(uploadCalls[0].policy === CHARACTER_DETAIL_UPLOAD_POLICY);

            await service.uploadSheetMedia({
                characterId: CHARACTER_ID,
                file: { buffer: Buffer.from("sheet-data"), originalname: "sheet.png" },
                folder: "another-bad-folder",
                userId: USER_ID,
                projectId: PROJECT_ID,
            });

            assert.equal(uploadCalls[1].policy.storageFolder, "character-sheets");
            assert.ok(uploadCalls[1].policy === CHARACTER_SHEET_UPLOAD_POLICY);
        });

        it("detail upload/attach uses pure role='detail' with zero is_primary state and never mutates characters", async () => {
            const char = charactersStore.find((c) => c.id === CHARACTER_ID);
            assert.equal(char.primary_media_id, null);

            const detailRes = await service.uploadDetailMedia({
                characterId: CHARACTER_ID,
                file: { buffer: Buffer.from("detail-bytes"), originalname: "detail.png" },
                userId: USER_ID,
                projectId: PROJECT_ID,
            });
            assert.equal(char.primary_media_id, null, "Detail upload must NEVER write characters.primary_media_id");
            assert.equal(detailRes.media.role, "detail");
            assert.equal(detailRes.media.mediaRole, "detail");
            assert.equal("is_primary" in detailRes.media, false, "Detail DTO must NOT expose is_primary");
            assert.equal("isPrimary" in detailRes.media, false, "Detail DTO must NOT expose isPrimary");
            const detailLink = charMediaStore.find((cm) => cm.media_id === detailRes.media.id);
            assert.equal(detailLink.role, "detail");
            assert.equal("is_primary" in detailLink, false);

            mockDb.characterMedia.attachMedia = async () => {
                throw new Error("Simulated mid-way detail attach failure");
            };

            await assert.rejects(
                () => service.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("failing-detail"), originalname: "detail-fail.png" },
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err.message === "Simulated mid-way detail attach failure"
            );

            assert.equal(char.primary_media_id, null, "Detail mid-way failure must never mutate characters");
        });

        it("sheet attach failure mid-way rolls back media/storage and keeps previous latest sheet intact", async () => {
            const sheetRes = await service.uploadSheetMedia({
                characterId: CHARACTER_ID,
                file: { buffer: Buffer.from("sheet-bytes"), originalname: "sheet.png" },
                userId: USER_ID,
                projectId: PROJECT_ID,
            });
            assert.equal(sheetRes.media.role, "sheet");
            assert.equal(sheetRes.media.mediaRole, "sheet");
            assert.equal("is_primary" in sheetRes.media, false, "Sheet DTO must NOT expose is_primary");
            assert.equal("isPrimary" in sheetRes.media, false, "Sheet DTO must NOT expose isPrimary");

            const establishedSheetId = sheetRes.media.id;
            mockDb.characterMedia.attachMedia = async () => {
                throw new Error("Simulated sheet attach failure");
            };

            await assert.rejects(
                () => service.uploadSheetMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("failing-sheet"), originalname: "sheet2.png" },
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                }),
                (err) => err.message === "Simulated sheet attach failure"
            );

            const latestAfterFailure = await mockDb.characterMedia.getLatestSheetMedia(CHARACTER_ID);
            assert.equal(latestAfterFailure?.media_id, establishedSheetId, "Previous latest sheet must remain active on rollback");
            assert.equal(mediaStore.length, 1, "Failed sheet media row must be rolled back");
            assert.equal(discardCalls.length, 1, "Failed sheet storage object must be discarded");
        });

        it("CharacterMediaService end-to-end integration with real CharacterMediaRepository (in-memory) attaches sheet & detail and promotes detail to sheet cleanly", async () => {
            CharacterMediaRepository.enableTestMemoryFallback();
            try {
                const realRepo = new CharacterMediaRepository();
                const realMediaList = [];
                let charPrimary = null;

                const integrationService = new CharacterMediaService({
                    db: {
                        characters: {
                            findByCharacterId: async () => ({
                                id: CHARACTER_ID,
                                project_id: PROJECT_ID,
                                user_id: USER_ID,
                                primary_media_id: charPrimary,
                            }),
                            updateCharacterFields: async (_id, f) => {
                                if (f.primary_media_id !== undefined) charPrimary = f.primary_media_id;
                            },
                        },
                        characterMedia: realRepo,
                        media: {
                            createMedia: async (payload) => {
                                const rec = { id: `m-real-${realMediaList.length + 1}`, status: "success", ...payload };
                                realMediaList.push(rec);
                                return rec;
                            },
                            findById: async (id) => realMediaList.find((m) => m.id === id) || null,
                            deleteById: async (id) => {
                                const idx = realMediaList.findIndex((m) => m.id === id);
                                if (idx !== -1) realMediaList.splice(idx, 1);
                            },
                        },
                    },
                    storageService: { deleteByUrl: async () => {} },
                    mediaUploadService: mockUploadService,
                    assertOwns: async (resourceType, id) => {
                        if (resourceType === "character" && id === CHARACTER_ID) {
                            return { id: CHARACTER_ID, project_id: PROJECT_ID, user_id: USER_ID, primary_media_id: charPrimary };
                        }
                        return { id };
                    },
                });

                const sheetRes = await integrationService.uploadSheetMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("real-sheet"), originalname: "sheet.png" },
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                });
                assert.ok(sheetRes.ok);
                assert.equal(charPrimary, null, "Must not dual-write characters.primary_media_id");
                assert.equal("is_primary" in sheetRes.media, false);
                assert.equal("isPrimary" in sheetRes.media, false);
                const latestSheet = await realRepo.getLatestSheetMedia(CHARACTER_ID);
                assert.equal(latestSheet?.media_id, sheetRes.media.id);
                assert.equal(latestSheet?.role, "sheet");
                assert.equal("is_primary" in latestSheet, false);

                const detailRes = await integrationService.uploadDetailMedia({
                    characterId: CHARACTER_ID,
                    file: { buffer: Buffer.from("real-detail"), originalname: "detail.png" },
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                });
                assert.ok(detailRes.ok);
                assert.equal("is_primary" in detailRes.media, false);
                assert.equal("isPrimary" in detailRes.media, false);
                const allLinks = await realRepo.findByCharacter(CHARACTER_ID);
                const detailLink = allLinks.find((l) => l.media_id === detailRes.media.id);
                assert.equal(detailLink?.role, "detail");
                assert.equal("is_primary" in detailLink, false);
                const latestAfterDetail = await realRepo.getLatestSheetMedia(CHARACTER_ID);
                assert.equal(latestAfterDetail?.media_id, sheetRes.media.id, "Detail attach must not alter latest sheet");

                // Re-attaching an existing detail mediaId as sheet promotes its role and timestamp
                const prevDetailCreatedAt = detailLink.created_at;
                const promotedRes = await integrationService.uploadSheetMedia({
                    characterId: CHARACTER_ID,
                    mediaId: detailRes.media.id,
                    userId: USER_ID,
                    projectId: PROJECT_ID,
                });
                assert.ok(promotedRes.ok);
                assert.equal(promotedRes.media.role, "sheet");
                const latestAfterPromote = await realRepo.getLatestSheetMedia(CHARACTER_ID);
                assert.equal(latestAfterPromote?.media_id, detailRes.media.id, "Promoted detail must become latest sheet");
                assert.equal(latestAfterPromote?.role, "sheet");
                assert.ok(
                    Date.parse(latestAfterPromote.created_at) >= Date.parse(prevDetailCreatedAt),
                    "Promoted row must update created_at timestamp"
                );
            } finally {
                CharacterMediaRepository.disableTestMemoryFallback();
            }
        });
    });
});
}

// ─── Source: characterMediaWorkflowIdResolution.test.js ───
{
describe("Workflow ID resolution to media relation in Character & Element services (decoupled entity tables)", () => {
  it("CharacterMediaService.uploadDetailMedia with workflow ID resolves source media and links character_media with role 'detail'", async () => {
    let attachedPayload = null;
    let createMediaCalled = false;

    const mockSourceMedia = {
      id: "media-uuid-456",
      project_id: "proj-1",
      url: "https://storage.example.com/generated-shot.png",
      width: 1024,
      height: 1024,
      status: "success",
    };

    const mockDb = {
      characters: {
        findByCharacterId: async (id) =>
          id === "char-1" ? { id: "char-1", project_id: "proj-1", user_id: "user-1" } : null,
      },
      media: {
        findById: async (id) => (id === "media-uuid-456" ? mockSourceMedia : null),
        findMediaByIdOrAsset: async (id) => (id === "wf-source-123" ? mockSourceMedia : null),
        findByAsset: async (id) => (id === "wf-source-123" ? [mockSourceMedia] : []),
        createMedia: async () => {
          createMediaCalled = true;
          return { id: "new-media-uuid" };
        },
      },
      characterMedia: {
        findByCharacter: async () => [],
        attachMedia: async (payload) => {
          attachedPayload = payload;
          return { ...payload, is_existing: false };
        },
      },
    };

    const service = new CharacterMediaService({
      db: mockDb,
      storageService: {},
      mediaUploadService: { upload: async () => ({ uploaded: [] }), discard: async () => ({}) },
      assertOwns: async (resourceType, id) => {
        if (resourceType === "character") return { id: "char-1", project_id: "proj-1", user_id: "user-1" };
        if (resourceType === "media" && id === "media-uuid-456") return mockSourceMedia;
        throw new CrudServiceError("Not found", { statusCode: 404, errorCode: "NOT_FOUND" });
      },
    });

    const result = await service.uploadDetailMedia({
      characterId: "char-1",
      mediaId: "wf-source-123",
      projectId: "proj-1",
      userId: "user-1",
    });

    assert.equal(result.ok, true);
    assert.equal(createMediaCalled, false, "Should not create a duplicate media row for an existing asset");
    assert.ok(attachedPayload, "Should link existing media to character in character_media");
    assert.equal(attachedPayload.characterId, "char-1");
    assert.equal(attachedPayload.mediaId, "media-uuid-456");
    assert.equal(attachedPayload.role, "detail");
    assert.equal(result.media.id, "media-uuid-456");
  });

  it("CharacterMediaService.uploadSheetMedia with workflow ID resolves source media and attaches character_media with role='sheet' (no is_primary)", async () => {
    let attachedPayload = null;
    let characterFieldsUpdated = null;

    const mockSourceMedia = {
      id: "media-uuid-789",
      project_id: "proj-1",
      url: "https://storage.example.com/character-sheet.png",
      width: 1344,
      height: 768,
      status: "success",
    };

    const mockDb = {
      media: {
        findById: async (id) => (id === "media-uuid-789" ? mockSourceMedia : null),
        findMediaByIdOrAsset: async (id) => (id === "wf-sheet-source" ? mockSourceMedia : null),
        createMedia: async () => ({ id: "fail-media" }),
      },
      characters: {
        findByCharacterId: async () => ({ id: "char-1", project_id: "proj-1", user_id: "user-1" }),
        updateCharacterFields: async (charId, fields) => {
          characterFieldsUpdated = { charId, fields };
          return {};
        },
      },
      characterMedia: {
        attachMedia: async (payload) => {
          attachedPayload = payload;
          return { ...payload, is_existing: false };
        },
      },
    };

    const service = new CharacterMediaService({
      db: mockDb,
      storageService: {},
      mediaUploadService: { upload: async () => ({ uploaded: [] }), discard: async () => ({}) },
      assertOwns: async (resourceType, id) => {
        if (resourceType === "character") return { id: "char-1", project_id: "proj-1", user_id: "user-1" };
        if (resourceType === "media" && id === "media-uuid-789") return mockSourceMedia;
        throw new CrudServiceError("Not found", { statusCode: 404, errorCode: "NOT_FOUND" });
      },
    });

    const result = await service.uploadSheetMedia({
      characterId: "char-1",
      mediaId: "wf-sheet-source",
      projectId: "proj-1",
      userId: "user-1",
    });

    assert.equal(result.ok, true);
    assert.ok(attachedPayload, "Must link sheet media in character_media");
    assert.equal(attachedPayload.characterId, "char-1");
    assert.equal(attachedPayload.mediaId, "media-uuid-789");
    assert.equal(attachedPayload.role, "sheet");
    assert.equal("autoPrimary" in attachedPayload, false, "Must NOT pass autoPrimary");
    assert.equal("is_primary" in result.media, false, "Sheet media DTO must NOT expose is_primary");
    assert.equal("isPrimary" in result.media, false, "Sheet media DTO must NOT expose isPrimary");
    assert.equal(characterFieldsUpdated, null, "Must not write dropped status/primary_media_id columns to characters");
  });

  it("ElementMediaService.addReferenceMedia with workflow ID resolves source media and links element_media", async () => {
    let attachedPayload = null;
    let updatedElement = null;

    const mockSourceMedia = {
      id: "media-elem-source-456",
      project_id: "proj-1",
      url: "https://storage.example.com/prop.png",
      width: 1024,
      height: 1024,
      status: "success",
    };

    const mockDb = {
      elements: {
        resolveRecord: async (id) => ({ id, workflow_id: null, project_id: "proj-1", user_id: "user-1", source_images: [] }),
        update: async (id, patch) => {
          updatedElement = { id, patch };
          return {};
        },
      },
      media: {
        findById: async (id) => (id === "media-elem-source-456" ? mockSourceMedia : null),
        findMediaByIdOrAsset: async (id) => (id === "wf-source-prop" ? mockSourceMedia : null),
        createMedia: async () => ({ id: "fail" }),
      },
      elementMedia: {
        findByElement: async () => [],
        attachMedia: async (payload) => {
          attachedPayload = payload;
          return { ...payload, is_cover: true, is_existing: false };
        },
      },
    };

    const service = new ElementMediaService({
      db: mockDb,
      storageService: {},
      mediaUploadService: { upload: async () => ({ uploaded: [] }), discard: async () => ({}) },
      assertOwns: async (resourceType, id) => {
        if (resourceType === "element") return { id, project_id: "proj-1", user_id: "user-1" };
        if (resourceType === "media" && id === "media-elem-source-456") return mockSourceMedia;
        throw new CrudServiceError("Not found", { statusCode: 404, errorCode: "NOT_FOUND" });
      },
    });

    const result = await service.addReferenceMedia({
      elementId: "11111111-1111-4111-8111-111111111111",
      mediaId: "wf-source-prop",
      projectId: "proj-1",
      userId: "user-1",
    });

    assert.equal(result.media.id, "media-elem-source-456");
    assert.ok(attachedPayload, "Must link media to element in element_media");
    assert.equal(attachedPayload.elementId, "11111111-1111-4111-8111-111111111111");
    assert.equal(attachedPayload.mediaId, "media-elem-source-456");
    assert.equal("role" in attachedPayload, false, "ElementMediaService must not pass role");
    assert.equal(attachedPayload.autoCover, true);
    assert.equal(result.media.is_cover, true);
    assert.equal(updatedElement, null, "Must NOT dual-write dropped element.primary_media_id or source_images");
  });

  it("CharacterMediaService.removeMedia (and removeDetailMedia) unlinks character_media via 3-table RPC (role=null for both sheet & detail) and keeps storage intact when NOT orphaned", async () => {
    let unlinkCall = null;
    let storageDeleteCalled = false;

    const mockDb = {
      characters: {
        findByCharacterId: async (id) => ({ id, project_id: "proj-1", user_id: "user-1" }),
      },
      media: {
        findById: async () => ({
          id: "media-uuid-456",
          role: "detail",
          step_id: "character_detail",
          url: "https://storage.example.com/asset.png",
        }),
      },
      characterMedia: {
        findByMedia: async () => [{ character_id: "char-1", media_id: "media-uuid-456", role: "detail" }],
        unlinkAndReapOrphan: async (charId, mediaId, role) => {
          unlinkCall = { charId, mediaId, role };
          return {
            unlinked: true,
            is_orphan: false,
            storage_url: null,
            remaining_links: 1,
          };
        },
      },
    };

    const service = new CharacterMediaService({
      db: mockDb,
      storageService: {
        deleteByUrl: async () => {
          storageDeleteCalled = true;
        },
      },
      mediaUploadService: { upload: async () => ({}) },
      assertOwns: async () => ({ id: "char-1", project_id: "proj-1", user_id: "user-1" }),
    });

    const result = await service.removeDetailMedia({
      characterId: "char-1",
      mediaId: "media-uuid-456",
      userId: "user-1",
    });

    assert.equal(result.ok, true);
    assert.equal(result.unlinked, true);
    assert.equal(result.media_reaped, false);
    assert.deepEqual(unlinkCall, { charId: "char-1", mediaId: "media-uuid-456", role: "detail" });
    assert.equal(storageDeleteCalled, false, "Must NOT delete storage file when media still has links elsewhere");

    // And generalized removeMedia unlinks with role=null (both sheet and detail)
    const v1Result = await service.removeMedia({
      characterId: "char-1",
      mediaId: "media-uuid-456",
      userId: "user-1",
    });
    assert.equal(v1Result.unlinked, true);
    assert.deepEqual(unlinkCall, { charId: "char-1", mediaId: "media-uuid-456", role: null });
  });

  it("CharacterMediaService.removeDetailMedia deletes storage ONLY when 3-table RPC confirms is_orphan=true", async () => {
    const deletedUrls = [];
    const mockDb = {
      characters: {
        findByCharacterId: async (id) => ({ id, project_id: "proj-1", user_id: "user-1" }),
      },
      media: {
        findById: async () => ({ id: "media-orphan-1", url: "https://storage.example.com/orphan.png" }),
      },
      characterMedia: {
        findByMedia: async () => [{ character_id: "char-1", media_id: "media-orphan-1", role: "detail" }],
        unlinkAndReapOrphan: async () => ({
          unlinked: true,
          is_orphan: true,
          storage_url: "https://storage.example.com/orphan.png",
          remaining_links: 0,
        }),
      },
    };

    const service = new CharacterMediaService({
      db: mockDb,
      storageService: { deleteByUrl: async (url) => deletedUrls.push(url) },
      mediaUploadService: { upload: async () => ({}) },
      assertOwns: async () => ({ id: "char-1", project_id: "proj-1", user_id: "user-1" }),
    });

    const result = await service.removeDetailMedia({
      characterId: "char-1",
      mediaId: "media-orphan-1",
      userId: "user-1",
    });

    assert.equal(result.ok, true);
    assert.deepEqual(deletedUrls, ["https://storage.example.com/orphan.png"]);
  });

  it("CharacterMediaService.uploadDetailMedia rejects cross-user asset reference with 404", async () => {
    const mockVictimMedia = {
      id: "media-victim-999",
      user_id: "victim-user",
      project_id: "proj-1",
      url: "https://storage.example.com/victim.png",
      status: "success",
    };

    const mockDb = {
      characters: {
        findByCharacterId: async () => ({ id: "char-1", project_id: "proj-1", user_id: "user-1" }),
      },
      media: {
        findById: async (id) => (id === "media-victim-999" ? mockVictimMedia : null),
        findMediaByIdOrAsset: async (id) => (id === "wf-victim-999" ? mockVictimMedia : null),
      },
      characterMedia: {
        findByCharacter: async () => [],
      },
    };

    const service = new CharacterMediaService({
      db: mockDb,
      storageService: {},
      mediaUploadService: { upload: async () => ({}) },
      assertOwns: async (resourceType, id, userId) => {
        if (resourceType === "character" && userId === "user-1") {
          return { id: "char-1", project_id: "proj-1", user_id: "user-1" };
        }
        throw new CrudServiceError("Media not found", { statusCode: 404, errorCode: "NOT_FOUND" });
      },
    });

    await assert.rejects(
      async () => {
        await service.uploadDetailMedia({
          characterId: "char-1",
          mediaId: "wf-victim-999",
          projectId: "proj-1",
          userId: "user-1",
        });
      },
      (err) => err.statusCode === 404
    );
  });

  it("CharacterMediaService.uploadDetailMedia rejects cross-project asset reference with 404", async () => {
    const mockOtherProjMedia = {
      id: "media-other-proj-888",
      user_id: "user-1",
      project_id: "proj-OTHER",
      url: "https://storage.example.com/other.png",
      status: "success",
    };

    const mockDb = {
      characters: {
        findByCharacterId: async () => ({ id: "char-1", project_id: "proj-1", user_id: "user-1" }),
      },
      media: {
        findById: async (id) => (id === "media-other-proj-888" ? mockOtherProjMedia : null),
        findMediaByIdOrAsset: async (id) => (id === "wf-other-proj-888" ? mockOtherProjMedia : null),
      },
      characterMedia: {
        findByCharacter: async () => [],
      },
    };

    const service = new CharacterMediaService({
      db: mockDb,
      storageService: {},
      mediaUploadService: { upload: async () => ({}) },
      assertOwns: async (resourceType) => {
        if (resourceType === "character") return { id: "char-1", project_id: "proj-1", user_id: "user-1" };
        return mockOtherProjMedia;
      },
    });

    await assert.rejects(
      async () => {
        await service.uploadDetailMedia({
          characterId: "char-1",
          mediaId: "wf-other-proj-888",
          projectId: "proj-1",
          userId: "user-1",
        });
      },
      (err) => err.statusCode === 404
    );
  });

  it("ElementMediaService.addReferenceMedia rejects cross-user and cross-project asset references with 404", async () => {
    const mockVictimMedia = {
      id: "media-victim-777",
      user_id: "victim-user",
      project_id: "proj-1",
      url: "https://storage.example.com/victim2.png",
      status: "success",
    };

    const mockDb = {
      elements: {
        resolveRecord: async (id) => ({ id, workflow_id: null, project_id: "proj-1", user_id: "user-1" }),
      },
      media: {
        findById: async (id) => (id === "media-victim-777" ? mockVictimMedia : null),
        findMediaByIdOrAsset: async (id) => (id === "wf-victim-777" ? mockVictimMedia : null),
      },
      elementMedia: {
        findByElement: async () => [],
      },
    };

    const service = new ElementMediaService({
      db: mockDb,
      storageService: {},
      mediaUploadService: { upload: async () => ({ uploaded: [] }), discard: async () => ({}) },
      assertOwns: async (resourceType, id, userId) => {
        if (resourceType === "element" && userId === "user-1") {
          return { id, project_id: "proj-1", user_id: "user-1" };
        }
        throw new CrudServiceError("Media not found", { statusCode: 404, errorCode: "NOT_FOUND" });
      },
    });

    await assert.rejects(
      async () => {
        await service.addReferenceMedia({
          elementId: "11111111-1111-4111-8111-111111111111",
          mediaId: "wf-victim-777",
          projectId: "proj-1",
          userId: "user-1",
        });
      },
      (err) => err.statusCode === 404
    );
  });
});
}

// ─── Source: sheetGenerationWorkflowMediaRealService.test.js ───
{
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = "test";
}


describe("Sheet Generation real service layer tests — workflow_media integrity", () => {
  let originalRpc;

  beforeEach(() => {
    originalRpc = supabase.rpc;
  });

  afterEach(() => {
    supabase.rpc = originalRpc;
    setDb(null);
  });

  it("1. Character Sheet Generation path: links character_media with polymorphic serverContext and fails closed on attach error", async () => {
    const mediaTable = new Map();
    const charMediaTable = [];
    const dispatchCalls = [];
    const charPrimaryUpdates = [];

    const realDb = {
      media: {
        createMedia: async (data) => {
          const row = { id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, ...data };
          mediaTable.set(row.id, row);
          return row;
        },
        updateMedia: async (id, fields) => {
          const existing = mediaTable.get(id) || {};
          const updated = { ...existing, ...fields };
          mediaTable.set(id, updated);
          return updated;
        },
      },
      characters: {
        findByCharacterId: async (id) => ({ id, workflow_id: null, project_id: "proj-100", name: "Hero" }),
        updateCharacterFields: async (id, fields) => {
          charPrimaryUpdates.push({ id, fields });
          return { id, ...fields };
        },
      },
      characterMedia: {
        attachMedia: async (payload) => {
          const link = {
            character_id: payload.characterId,
            media_id: payload.mediaId,
            role: payload.role,
            hadAutoPrimary: "autoPrimary" in payload,
          };
          charMediaTable.push(link);
          return link;
        },
      },
    };

    const mockDispatcher = {
      dispatch: async (payload) => {
        dispatchCalls.push(payload);
        return { executionId: payload.executionId, workflowRunId: payload.executionId };
      },
    };

    // A. Success path: verify placeholder media, character_media link, and polymorphic serverContext (no workflow_id)
    const charGenService = new CharacterGenerationService({
      db: realDb,
      workflowDispatcher: mockDispatcher,
    });

    const res = await charGenService.enqueueSheetGeneration({
      characterId: "char-success-1",
      prompt: "Epic fantasy knight",
      projectId: "proj-100",
      userId: "user-100",
      name: "Knight",
    });

    assert.ok(res.placeholderMedia?.id, "Placeholder media must be created");
    assert.equal(res.status, "processing");
    const createdMedia = mediaTable.get(res.placeholderMedia.id);
    assert.equal(createdMedia.status, "processing");
    assert.equal(createdMedia.step_id, "image_generation");

    const sheetLinks = charMediaTable.filter(
      (cm) => cm.character_id === "char-success-1" && cm.media_id === res.placeholderMedia.id
    );
    assert.equal(sheetLinks.length, 1, "character_media link must be created for character sheet placeholder");
    assert.equal(sheetLinks[0].role, "sheet");
    assert.equal(sheetLinks[0].hadAutoPrimary, false, "Must NOT pass autoPrimary to attachMedia");
    assert.equal(dispatchCalls.length, 1);
    assert.deepEqual(dispatchCalls[0].serverContext, {
      targetType: "character",
      targetId: "char-success-1",
      characterId: "char-success-1",
      mediaIds: [res.placeholderMedia.id],
      projectId: "proj-100",
    });
    assert.equal(dispatchCalls[0].serverContext.workflowId, undefined, "Must NOT pass container workflowId");
    assert.equal(charPrimaryUpdates.length, 0, "Primary media lives exclusively in character_media");

    // B. Failure path: if linking fails, placeholder media must NOT remain orphaned in processing status
    const failingDb = {
      ...realDb,
      characterMedia: {
        attachMedia: async () => {
          throw new Error("Simulated foreign key constraint violation");
        },
      },
    };

    const failingCharGenService = new CharacterGenerationService({
      db: failingDb,
      workflowDispatcher: mockDispatcher,
    });

    await assert.rejects(
      async () => {
        await failingCharGenService.enqueueSheetGeneration({
          characterId: "char-fail-1",
          prompt: "Epic rogue",
          projectId: "proj-100",
          userId: "user-100",
          name: "Rogue",
        });
      },
      /Simulated foreign key constraint violation|Failed to link/
    );

    // C. Fail-closed on attachMedia returning null
    let enqueueCallCount = 0;
    const trackedDispatcher = {
      dispatch: async ({ executionId }) => {
        enqueueCallCount++;
        return { executionId, workflowRunId: executionId };
      },
    };

    const nullLinkDb = {
      ...realDb,
      characterMedia: {
        attachMedia: async () => null,
      },
    };

    const nullLinkCharGenService = new CharacterGenerationService({
      db: nullLinkDb,
      workflowDispatcher: trackedDispatcher,
    });

    await assert.rejects(
      async () => {
        await nullLinkCharGenService.enqueueSheetGeneration({
          characterId: "char-null-1",
          prompt: "Epic wizard",
          projectId: "proj-100",
          userId: "user-100",
          name: "Wizard",
        });
      },
      /Failed to link placeholder media/
    );

    assert.equal(enqueueCallCount, 0, "Job must NOT be enqueued into BullMQ when attach returns null");

    const allMedia = Array.from(mediaTable.values());
    const orphanedProcessing = allMedia.filter(
      (m) => m.status === "processing" && !charMediaTable.some((cm) => cm.media_id === m.id)
    );
    assert.equal(orphanedProcessing.length, 0, "No media should remain in 'processing' without a character_media link");

    const failedPlaceholder = allMedia.find((m) => m.step_id === "image_generation" && m.status === "failed");
    assert.ok(failedPlaceholder, "Failed placeholder media must be marked with status 'failed'");
  });

  it("3. Element Creation with sourceImages: creates standalone element and links element_media (ZERO workflow row)", async () => {
    const mediaTable = new Map();
    const elementMediaTable = [];
    const elementTable = new Map();
    let workflowCreated = false;

    const standaloneDb = {
      media: {
        createMedia: async (data) => {
          const row = { id: `m-elem-${mediaTable.size + 1}`, ...data };
          mediaTable.set(row.id, row);
          return row;
        },
        findById: async (id) => mediaTable.get(id) || null,
      },
      assets: {
        createAsset: async () => {
          workflowCreated = true;
          throw new Error("createAsset must NOT be called for standalone elements");
        },
      },
      elements: {
        create: async (data) => {
          const row = { id: "11111111-1111-4111-8111-111111111111", ...data };
          elementTable.set(row.id, row);
          return row;
        },
        resolveRecord: async (id) => elementTable.get(id) || null,
        update: async (id, patch) => {
          const existing = elementTable.get(id) || { id };
          const updated = { ...existing, ...patch };
          elementTable.set(id, updated);
          return updated;
        },
      },
      elementMedia: {
        findByElement: async (elementId) => elementMediaTable.filter((em) => em.element_id === elementId),
        getCoverMedia: async (elementId) => elementMediaTable.find((em) => em.element_id === elementId && em.is_cover) || null,
        attachMedia: async ({ elementId, mediaId, autoCover }) => {
          const hasCover = elementMediaTable.some((em) => em.element_id === elementId && em.is_cover);
          const isCover = Boolean(autoCover && !hasCover);
          const link = { element_id: elementId, media_id: mediaId, is_cover: isCover, is_existing: false };
          elementMediaTable.push(link);
          return link;
        },
      },
    };

    const elementMediaService = new ElementMediaService({
      db: standaloneDb,
      storageService: {},
      mediaUploadService: {
        upload: async ({ files }) => ({
          uploaded: files.map((f, i) => ({
            url: f,
            storageKey: `user-1/elements/sheet-${i + 1}.png`,
            width: 1024,
            height: 1024,
          })),
        }),
        discard: async () => ({}),
      },
      assertOwns: async (_type, id) => elementTable.get(id) || { id, project_id: "proj-1", user_id: "user-1" },
    });

    const elementService = new ElementService({
      db: standaloneDb,
      mediaService: elementMediaService,
      analysisService: { analyzeElement: async () => ({}) },
      assertOwns: async () => true,
    });

    const created = await elementService.createElement({
      name: "Magic Sword",
      sourceImages: ["https://cdn.example.com/sword-sheet.png"],
      projectId: "proj-1",
      userId: "user-1",
      element_type: "object",
    });

    assert.equal(workflowCreated, false, "Standalone element creation must NOT touch public.workflow");
    assert.ok(created.element, "Element must be created");
    assert.equal(created.element.workflow_id, undefined, "Dropped workflow_id column must not be sent");
    assert.ok(created.element.cover_media_id, "DTO cover_media_id must be derived from element_media");

    const links = elementMediaTable.filter((em) => em.media_id === created.element.cover_media_id);
    assert.equal(links.length, 1, "Element media must have a link in element_media");
    assert.equal("role" in links[0], false, "element_media must not have a role column");
    assert.equal(links[0].is_cover, true);
  });

  it("4. AssetMediaRepository production fail-closed: throws if in-memory mode attempted outside test or if DB client not wired", async () => {
    const origEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";

      // A. enableTestMemoryFallback must throw in production
      assert.throws(
        () => AssetMediaRepository.enableTestMemoryFallback(),
        /prohibited outside NODE_ENV=test/
      );

      // B. useMemoryFallback setter must throw in production
      assert.throws(
        () => {
          AssetMediaRepository.useMemoryFallback = true;
        },
        /prohibited outside NODE_ENV=test/
      );

      // C. In production, calling linkMedia when DB client is not wired must throw
      const unconfiguredRepo = new AssetMediaRepository();
      unconfiguredRepo.client = () => null;

      await assert.rejects(
        async () => {
          await unconfiguredRepo.linkMedia({
            assetId: "wf-prod-fail",
            mediaId: "m-prod-fail",
            role: "output",
          });
        },
        /Database client is not wired/
      );
    } finally {
      process.env.NODE_ENV = origEnv || "test";
      AssetMediaRepository.enableTestMemoryFallback();
    }
  });

  it("5. Worker crash handler: marks ALL direct media in serverContext.mediaIds failed", async () => {
    process.env.NODE_ENV = "test";
    const { handleUseCaseWorkerFailure, useCaseWorker } = await import("../../../src/systems/generation/internal/workers/useCaseWorker.js");
    await import("../../../src/container.js");
    const { redisConnection, workerRedisConnection, rateLimitRedisConnection } = await import("#shared/redis");

    const mediaTable = new Map();
    const targetMediaId = "media-crash-idem-1";
    const targetMediaId2 = "media-crash-idem-2";
    mediaTable.set(targetMediaId, { id: targetMediaId, status: "processing" });
    mediaTable.set(targetMediaId2, { id: targetMediaId2, status: "processing" });

    const origMediaRepo = getMediaRepository();
    const mockMediaRepo = {
      updateFields: async (id, patch) => {
        const existing = mediaTable.get(id) || { id };
        const updated = { ...existing, ...patch };
        mediaTable.set(id, updated);
        return updated;
      },
    };
    configureMedia({ mediaRepo: mockMediaRepo });

    const mockMultiMediaJob = {
      id: "job-crash-multi-1",
      data: {
        serverContext: {
          workflowId: "wf-crash-multi-1",
          mediaIds: [targetMediaId, targetMediaId2],
        },
      },
    };

    try {
      await handleUseCaseWorkerFailure(mockMultiMediaJob, new Error("Crash"));
      assert.equal(mediaTable.get(targetMediaId).status, "failed", "First media must be marked failed");
      assert.equal(mediaTable.get(targetMediaId2).status, "failed", "ALL direct media in mediaIds must be marked failed");
    } finally {
      configureMedia({ mediaRepo: origMediaRepo });
      await useCaseWorker?.close?.().catch(() => {});
      await redisConnection?.quit().catch(() => redisConnection?.disconnect());
      await workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect());
      await rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect());
    }
  });

  it("6. Scenario E (H9): Same user submits 2 character-sheet generations on the same Character -> 2 unique executionId/jobId & independent outputs", async () => {
    let mediaSeq = 0;
    const mediaRows = new Map();
    const queuedJobs = [];
    let providerCalls = 0;

    const mockDb = {
      media: {
        createMedia: async (data) => {
          const id = `media-char-e-${++mediaSeq}`;
          const row = { id, ...data };
          mediaRows.set(id, row);
          return row;
        },
        updateMedia: async (id, patch) => {
          const updated = { ...(mediaRows.get(id) || { id }), ...patch };
          mediaRows.set(id, updated);
          return updated;
        },
        updateFields: async (id, patch) => {
          const updated = { ...(mediaRows.get(id) || { id }), ...patch };
          mediaRows.set(id, updated);
          return updated;
        },
      },
      characterMedia: {
        attachMedia: async ({ characterId, mediaId, role }) => ({ character_id: characterId, media_id: mediaId, role }),
      },
      characters: {
        updateCharacterFields: async () => ({}),
      },
    };

    const dispatcher = new WorkflowDispatchService({
      queue: {
        add: async (_name, payload, opts) => {
          const job = { id: opts.jobId, data: payload };
          queuedJobs.push(job);
          return job;
        },
      },
    });

    const charGenService = new CharacterGenerationService({
      db: mockDb,
      workflowDispatcher: dispatcher,
    });

    // Submit 2 character-sheet generations on the EXACT same characterId
    const [sheet1, sheet2] = await Promise.all([
      charGenService.enqueueSheetGeneration({
        characterId: "char-same-e-1",
        prompt: "Cyberpunk samurai version 1",
        projectId: "proj-e",
        userId: "user-scenario-e",
        name: "Kuro",
      }),
      charGenService.enqueueSheetGeneration({
        characterId: "char-same-e-1",
        prompt: "Cyberpunk samurai version 2",
        projectId: "proj-e",
        userId: "user-scenario-e",
        name: "Kuro",
      }),
    ]);

    assert.equal(sheet1.ok, true);
    assert.equal(sheet2.ok, true);
    assert.equal(sheet1.status, "processing");
    assert.equal(sheet2.status, "processing");
    assert.notEqual(sheet1.executionId, "char-same-e-1", "H9: executionId must be fresh UUID, never characterId");
    assert.notEqual(sheet2.executionId, "char-same-e-1", "H9: executionId must be fresh UUID, never characterId");
    assert.notEqual(sheet1.executionId, sheet2.executionId, "2 sheets on same character must have distinct executionIds");
    assert.equal(queuedJobs.length, 2);
    assert.notEqual(queuedJobs[0].id, queuedJobs[1].id, "2 distinct BullMQ jobIds");
    assert.notEqual(sheet1.placeholderMedia.id, sheet2.placeholderMedia.id, "2 distinct placeholder mediaIds");

    const { completeMedia } = await import("#media/tools");
    // Execute both jobs concurrently using fresh isolated engines and verify independent outputs
    const execResults = await Promise.all(
      queuedJobs.map((job) =>
        createWorkflowEngine().runWorkflow(job.data.useCaseId, job.data.input, {
          userId: job.data.userId,
          executionId: job.data.executionId,
          runId: job.data.workflowRunId,
          jobId: job.id,
          adapters: { completeMedia },
          nodeContext: {
            db: mockDb,
            mediaRepository: mockDb.media,
            executeLLM: async ({ prompt }) => ({
              content: prompt,
              json: { is_safe: true, sanitized_prompt: prompt, prompt, description: prompt, character_description: prompt },
            }),
            executeProvider: async () => {
              const n = ++providerCalls;
              return {
                assets: [{ url: `https://cdn.example.com/sheets/char-same-e-1-sheet-${n}.png`, width: 1344, height: 768 }],
              };
            },
          },
        })
      )
    );

    assert.equal(execResults.length, 2);
    assert.equal(execResults[0].status, "completed");
    assert.equal(execResults[1].status, "completed");
    assert.equal(providerCalls, 2);
    const out1 = mediaRows.get(sheet1.placeholderMedia.id);
    const out2 = mediaRows.get(sheet2.placeholderMedia.id);
    assert.equal(out1.status, "success");
    assert.equal(out2.status, "success");
    assert.notEqual(out1.url, out2.url, "Each character sheet run produces an independent output URL");
  });

  it("7. H10: CharacterGenerationService handles INSUFFICIENT_FUNDS gracefully (status='saved', needsCredits=true)", async () => {
    const mediaRows = new Map();
    const mockDb = {
      media: {
        createMedia: async (data) => {
          const row = { id: "media-h10-1", ...data };
          mediaRows.set(row.id, row);
          return row;
        },
        updateMedia: async (id, patch) => {
          const updated = { ...(mediaRows.get(id) || { id }), ...patch };
          mediaRows.set(id, updated);
          return updated;
        },
      },
      characterMedia: {
        attachMedia: async ({ characterId, mediaId, role }) => ({ character_id: characterId, media_id: mediaId, role }),
      },
      characters: { updateCharacterFields: async () => ({}) },
    };

    const mockDispatcher = {
      dispatch: async () => {
        const err = new Error("Insufficient credits for character sheet");
        err.code = "INSUFFICIENT_FUNDS";
        throw err;
      },
    };

    const charGenService = new CharacterGenerationService({
      db: mockDb,
      workflowDispatcher: mockDispatcher,
    });

    const result = await charGenService.enqueueSheetGeneration({
      characterId: "char-h10-1",
      prompt: "Golden knight",
      projectId: "proj-h10",
      userId: "user-broke-h10",
      name: "Aurelius",
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, "saved");
    assert.equal(result.needsCredits, true);
    assert.equal(mediaRows.get("media-h10-1").status, "saved");
  });
});
}

// ─── T2: CharacterMediaRepository Pure Role Contract & Black-Box DTO Tests ───
{
describe("CharacterMediaRepository — Pure Role Contract, RPC Protocol & Black-Box Sheet DTO", () => {
  afterEach(() => {
    CharacterMediaRepository.disableTestMemoryFallback();
  });

  it("exposes pure role-only methods, removes legacy primary methods, and enforces production fail-closed memory guard", () => {
    const repo = new CharacterMediaRepository();
    for (const method of [
      "findByCharacter",
      "findByCharacterIds",
      "findByMedia",
      "getLatestSheetMedia",
      "attachMedia",
      "unlinkAndReapOrphan",
      "countLinksForMedia",
    ]) {
      assert.equal(typeof repo[method], "function", `CharacterMediaRepository.${method} must be a function`);
    }

    for (const removedMethod of [
      "getPrimaryMedia",
      "setPrimaryMedia",
      "setPrimaryMediaIfNone",
      "clearPrimaryMedia",
    ]) {
      assert.equal(repo[removedMethod], undefined, `CharacterMediaRepository.${removedMethod} must be removed`);
    }

    const origEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      assert.throws(() => CharacterMediaRepository.enableTestMemoryFallback(), /prohibited outside NODE_ENV=test/);
    } finally {
      process.env.NODE_ENV = origEnv || "test";
    }
  });

  it("invokes exact pure-role Postgres RPCs (attach_character_media without p_auto_primary, unlink_character_media_and_reap_orphan without was_primary) and getLatestSheetMedia", async () => {
    const rpcCalls = [];
    const mockClient = {
      rpc: async (fnName, params) => {
        rpcCalls.push({ fnName, params });
        if (fnName === "attach_character_media") {
          return {
            data: {
              character_id: params.p_character_id,
              media_id: params.p_media_id,
              role: params.p_role,
              current_count: 1,
              max_allowed: params.p_max_allowed,
              is_existing: false,
            },
            error: null,
          };
        }
        if (fnName === "unlink_character_media_and_reap_orphan") {
          return {
            data: {
              unlinked: true,
              is_orphan: true,
              storage_url: "https://storage.test/char-1.png",
              remaining_links: 0,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      },
      from: () => ({
        select: () => ({
          eq: () => ({
            order: async () => ({
              data: [
                {
                  id: "link-1",
                  character_id: "char-1",
                  media_id: "media-1",
                  role: "sheet",
                  metadata: {},
                  created_at: "2026-12-04T00:00:00Z",
                  media: { id: "media-1", url: "https://storage.test/char-1.png", status: "success", metadata: { width: 1344, height: 768 } },
                },
              ],
              error: null,
            }),
            eq: () => ({
              order: async () => ({
                data: [
                  {
                    id: "link-failed",
                    character_id: "char-1",
                    media_id: "media-failed-newer",
                    role: "sheet",
                    metadata: {},
                    created_at: "2026-12-05T00:00:00Z",
                    media: { id: "media-failed-newer", url: null, status: "failed", metadata: {} },
                  },
                  {
                    id: "link-1",
                    character_id: "char-1",
                    media_id: "media-1",
                    role: "sheet",
                    metadata: {},
                    created_at: "2026-12-04T00:00:00Z",
                    media: { id: "media-1", url: "https://storage.test/char-1.png", status: "success", metadata: { width: 1344, height: 768 } },
                  },
                ],
                error: null,
              }),
            }),
            then: (resolve) => resolve({ count: 2, error: null }),
          }),
          in: () => ({
            order: async () => ({
              data: [
                {
                  id: "link-1",
                  character_id: "char-1",
                  media_id: "media-1",
                  role: "sheet",
                  metadata: {},
                  created_at: "2026-12-04T00:00:00Z",
                  media: { id: "media-1", url: "https://storage.test/char-1.png", status: "success", metadata: { width: 1344, height: 768 } },
                },
              ],
              error: null,
            }),
          }),
        }),
      }),
    };

    const repo = new CharacterMediaRepository();
    repo.client = () => mockClient;

    const attached = await repo.attachMedia({
      characterId: "char-1",
      mediaId: "media-1",
      role: "sheet",
      maxAllowed: 5,
    });
    assert.equal(attached.role, "sheet");
    assert.equal("is_primary" in attached, false);
    assert.deepEqual(rpcCalls[0], {
      fnName: "attach_character_media",
      params: {
        p_character_id: "char-1",
        p_media_id: "media-1",
        p_role: "sheet",
        p_max_allowed: 5,
      },
    });

    const reaped = await repo.unlinkAndReapOrphan("char-1", "media-1", "detail");
    assert.deepEqual(reaped, {
      unlinked: true,
      is_orphan: true,
      storage_url: "https://storage.test/char-1.png",
      remaining_links: 0,
    });
    assert.equal("was_primary" in reaped, false, "unlinkAndReapOrphan must NOT emit was_primary");
    assert.equal(rpcCalls[1].fnName, "unlink_character_media_and_reap_orphan");
    assert.deepEqual(rpcCalls[1].params, { p_character_id: "char-1", p_media_id: "media-1", p_role: "detail" });

    const rows = await repo.findByCharacter("char-1");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].width, 1344);
    assert.equal(rows[0].height, 768);
    assert.equal(rows[0].character_id, "char-1");
    assert.equal("is_primary" in rows[0], false, "Hydrated character_media row must NOT have is_primary");
    assert.equal("isPrimary" in rows[0], false, "Hydrated character_media row must NOT have isPrimary");

    const batch = await repo.findByCharacterIds(["char-1", "char-1"]);
    assert.equal(batch.length, 1);
    assert.equal("is_primary" in batch[0], false);

    // getLatestSheetMedia prefers latest non-failed sheet even when a newer sheet failed
    const latestSheet = await repo.getLatestSheetMedia("char-1");
    assert.equal(latestSheet.media_id, "media-1");
    assert.equal(latestSheet.url, "https://storage.test/char-1.png");
    assert.equal("is_primary" in latestSheet, false);

    const count = await repo.countLinksForMedia("media-1");
    assert.equal(count, 2);
  });

  it("in-memory attachMedia rejects legacy roles and promotes existing detail row to sheet with updated timestamp", async () => {
    CharacterMediaRepository.enableTestMemoryFallback();
    const repo = new CharacterMediaRepository();

    for (const legacyRole of ["avatar", "turnaround", "reference"]) {
      await assert.rejects(
        () => repo.attachMedia({ characterId: "char-mem-1", mediaId: `m-${legacyRole}`, role: legacyRole }),
        (err) => err.statusCode === 400 && /Invalid character_media role/.test(err.message)
      );
    }

    await repo.attachMedia({ characterId: "char-mem-1", mediaId: "m-sheet-1", role: "sheet" });
    await repo.attachMedia({ characterId: "char-mem-1", mediaId: "m-detail-1", role: "detail" });

    // Stamp deterministic older timestamps to verify promotion timestamp advance
    const store = CharacterMediaRepository.getMemoryStore();
    store[0].created_at = "2026-12-01T10:00:00.000Z";
    store[1].created_at = "2026-12-01T09:00:00.000Z";

    const beforePromote = await repo.getLatestSheetMedia("char-mem-1");
    assert.equal(beforePromote.media_id, "m-sheet-1");

    // Re-attaching existing detail mediaId as 'sheet' promotes role and updates created_at
    const promoted = await repo.attachMedia({ characterId: "char-mem-1", mediaId: "m-detail-1", role: "sheet" });
    assert.equal(promoted.is_existing, true);
    assert.equal(promoted.role, "sheet");
    assert.equal(promoted.current_count, 2);
    assert.equal("is_primary" in promoted, false);

    const afterPromote = await repo.getLatestSheetMedia("char-mem-1");
    assert.equal(afterPromote.media_id, "m-detail-1", "Promoted detail row must become the latest sheet");
    assert.equal(afterPromote.role, "sheet");
    assert.ok(Date.parse(afterPromote.created_at) > Date.parse("2026-12-01T10:00:00.000Z"));
  });

  it("black-box DTO helpers (formatCharacterMediaItem & resolveCharacterSheetMedia): zero is_primary and latest non-failed sheet by created_at DESC wins", () => {
    const olderSuccessDto = formatCharacterMediaItem({
      row: {
        character_id: "char-dto-1",
        media_id: "m-sheet-old",
        role: "sheet",
        is_primary: true, // must be ignored & stripped
        created_at: "2026-12-01T10:00:00.000Z",
      },
      mediaRecord: {
        id: "m-sheet-old",
        url: "https://cdn.test/sheet-old.png",
        status: "success",
        width: 1344,
        height: 768,
      },
      characterId: "char-dto-1",
      projectId: "proj-dto-1",
    });

    const latestSuccessDto = formatCharacterMediaItem({
      row: {
        character_id: "char-dto-1",
        media_id: "m-sheet-win",
        role: "sheet",
        created_at: "2026-12-02T10:00:00.000Z",
      },
      mediaRecord: {
        id: "m-sheet-win",
        url: "https://cdn.test/sheet-win.png",
        status: "success",
        width: 1344,
        height: 768,
      },
      characterId: "char-dto-1",
      projectId: "proj-dto-1",
    });

    const newestFailedDto = formatCharacterMediaItem({
      row: {
        character_id: "char-dto-1",
        media_id: "m-sheet-failed",
        role: "sheet",
        created_at: "2026-12-03T10:00:00.000Z",
      },
      mediaRecord: {
        id: "m-sheet-failed",
        url: null,
        status: "failed",
        error_message: "Provider timeout",
      },
      characterId: "char-dto-1",
      projectId: "proj-dto-1",
    });

    const newestDetailDto = formatCharacterMediaItem({
      row: {
        character_id: "char-dto-1",
        media_id: "m-detail-newest",
        role: "detail",
        created_at: "2026-12-04T10:00:00.000Z",
      },
      mediaRecord: {
        id: "m-detail-newest",
        url: "https://cdn.test/detail-newest.png",
        status: "success",
      },
      characterId: "char-dto-1",
      projectId: "proj-dto-1",
    });

    // (c) Zero is_primary / isPrimary on every formatted character media DTO
    for (const dto of [olderSuccessDto, latestSuccessDto, newestFailedDto, newestDetailDto]) {
      assert.equal("is_primary" in dto, false, "formatCharacterMediaItem must NOT emit is_primary");
      assert.equal("isPrimary" in dto, false, "formatCharacterMediaItem must NOT emit isPrimary");
      assert.ok(dto.role === "sheet" || dto.role === "detail");
      assert.equal(dto.mediaRole, dto.role);
    }

    // (a) Latest non-failed sheet by created_at DESC wins even when a newer sheet is failed
    const resolved = resolveCharacterSheetMedia([
      olderSuccessDto,
      newestDetailDto,
      newestFailedDto,
      latestSuccessDto,
    ]);
    assert.equal(resolved.sheetMediaId, "m-sheet-win");
    assert.equal(resolved.sheetMediaUrl, "https://cdn.test/sheet-win.png");
    assert.equal(resolved.sheetMedia.id, "m-sheet-win");

    // Fallback when ALL sheets failed -> returns latest failed sheet
    const allFailedResolved = resolveCharacterSheetMedia([
      { ...olderSuccessDto, status: "failed" },
      newestFailedDto,
      newestDetailDto,
    ]);
    assert.equal(allFailedResolved.sheetMediaId, "m-sheet-failed");

    // When only detail media exist -> returns null sheet
    const detailOnlyResolved = resolveCharacterSheetMedia([newestDetailDto]);
    assert.deepEqual(detailOnlyResolved, {
      sheetMedia: null,
      sheetMediaId: null,
      sheetMediaUrl: null,
    });
  });

  it("fails closed with 503 when T1 RPC is missing (42883)", async () => {
    const repo = new CharacterMediaRepository();
    repo.client = () => ({
      from: () => ({}),
      rpc: async () => ({ data: null, error: { code: "42883", message: "function attach_character_media does not exist" } }),
    });

    await assert.rejects(
      () => repo.attachMedia({ characterId: "char-1", mediaId: "media-1", role: "detail" }),
      (err) => err.statusCode === 503 && err.code === "ATTACH_RPC_UNAVAILABLE"
    );

    await assert.rejects(
      () => repo.unlinkAndReapOrphan("char-1", "media-1"),
      (err) => err.statusCode === 503 && err.code === "RPC_UNAVAILABLE"
    );
  });
});
}
