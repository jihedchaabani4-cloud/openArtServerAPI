import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { configureWorkspaceOwnership } from "#workspace/tools";
import * as charTools from "#workspace/tools";

const {
    configureCharacters,
    CharacterService,
    CharacterMediaService,
    CharactersError,
    CharactersValidationError,
} = charTools;

describe("Characters Peer Module — Basic CRUD & Role-Media Tools (T2 / #30)", () => {
    afterEach(() => {
        configureCharacters({ characterService: null, characterMediaService: null });
        configureWorkspaceOwnership({ resolvers: {} });
    });

    describe("1. createCharacter", () => {
        it("rejects with CharactersValidationError when projectId or userId is missing", async () => {
            await assert.rejects(
                () => charTools.createCharacter({ userId: "user-1", name: "Aria" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "projectId"
            );

            await assert.rejects(
                () => charTools.createCharacter({ projectId: "proj-1", userId: "   ", name: "Aria" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "userId"
            );
        });

        it("throws CharactersError when CharacterService is neither configured nor passed", async () => {
            await assert.rejects(
                () => charTools.createCharacter({ projectId: "proj-1", userId: "user-1", name: "Aria" }),
                (err) => err instanceof CharactersError && err.statusCode === 500
            );
        });

        it("delegates plain DTO payload cleanly to configured CharacterService.createCharacter", async () => {
            const received = [];
            const fakeService = {
                async createCharacter(payload) {
                    received.push(payload);
                    return {
                        characterId: "char-1",
                        status: "completed",
                        project_id: payload.projectId,
                        character: {
                            id: "char-1",
                            project_id: payload.projectId,
                            user_id: payload.userId,
                            name: payload.name,
                            description: payload.description,
                            sheet_media_id: "media-1",
                        },
                        media: { id: "media-1", url: "https://cdn.example/sheet.png" },
                    };
                },
            };
            configureCharacters({ characterService: fakeService });

            const result = await charTools.createCharacter({
                projectId: "proj-1",
                userId: "user-1",
                name: "Aria Thorne",
                description: "Silver-haired sorceress",
                traits: { eyes: "amethyst" },
                imageUrl: "https://cdn.example/source.png",
                references: ["ref-1"],
            });

            assert.equal(result.characterId, "char-1");
            assert.equal(result.status, "completed");
            assert.equal(received.length, 1);
            assert.deepEqual(received[0], {
                projectId: "proj-1",
                userId: "user-1",
                name: "Aria Thorne",
                prompt: "",
                description: "Silver-haired sorceress",
                traits: { eyes: "amethyst" },
                file: null,
                mediaId: null,
                imageUrl: "https://cdn.example/source.png",
                references: ["ref-1"],
            });
        });

        it("supports per-call characterService override and works end-to-end with real CharacterService", async () => {
            const storedChars = [];
            const storedMedia = [];
            const storedLinks = [];

            const mockDb = {
                characters: {
                    upsert: async (row) => {
                        storedChars.push(row);
                        return row;
                    },
                },
                media: {
                    createMedia: async (row) => {
                        const created = { id: `m-${storedMedia.length + 1}`, ...row };
                        storedMedia.push(created);
                        return created;
                    },
                },
                characterMedia: {
                    attachMedia: async ({ characterId, mediaId, role }) => {
                        storedLinks.push({ character_id: characterId, media_id: mediaId, role });
                        return { character_id: characterId, media_id: mediaId, role, is_existing: false };
                    },
                },
            };

            const mockAssertOwns = async (type, id, uid) => {
                if (type === "project" && id === "proj-1" && uid === "user-1") return { id };
                if (type === "character" && uid === "user-1") {
                    const found = storedChars.find((c) => c.id === id);
                    if (found) return found;
                }
                const err = new Error("Not found");
                err.statusCode = 404;
                throw err;
            };

            const mediaService = new CharacterMediaService({
                db: mockDb,
                storageService: { deleteByUrl: async () => {} },
                mediaUploadService: {
                    upload: async () => ({
                        uploaded: [{ url: "https://cdn.example/uploaded-sheet.png", width: 1024, height: 1024 }],
                    }),
                },
                assertOwns: mockAssertOwns,
            });
            const realService = new CharacterService({
                db: mockDb,
                mediaService,
                assertOwns: mockAssertOwns,
            });

            const res = await charTools.createCharacter({
                projectId: "proj-1",
                userId: "user-1",
                name: "Kaelen",
                description: "Desert ranger",
                imageUrl: "https://cdn.example/raw.png",
                characterService: realService,
            });

            assert.equal(res.status, "completed");
            assert.equal(res.character.name, "Kaelen");
            assert.equal(res.character.sheet_media_id, "m-1");
            assert.equal(storedLinks[0].role, "sheet");
            assert.deepEqual(storedChars[0].profile, {});
        });

        it("persists traits into profile.traits and attaches existing mediaId as role='sheet' without AI generation", async () => {
            const storedChars = [];
            const storedLinks = [];
            let generationCalled = false;
            const existingMedia = {
                id: "m-existing-sheet",
                project_id: "proj-1",
                user_id: "user-1",
                url: "https://cdn.example/existing-sheet.png",
                status: "success",
            };

            const mockDb = {
                characters: {
                    upsert: async (row) => {
                        storedChars.push(row);
                        return row;
                    },
                    findByCharacterId: async (id) => storedChars.find((c) => c.id === id) || null,
                },
                media: {
                    findById: async (id) => (id === existingMedia.id ? existingMedia : null),
                },
                characterMedia: {
                    attachMedia: async ({ characterId, mediaId, role }) => {
                        storedLinks.push({ character_id: characterId, media_id: mediaId, role });
                        return { character_id: characterId, media_id: mediaId, role, is_existing: false };
                    },
                },
            };

            const mockAssertOwns = async (type, id, uid) => {
                if (uid !== "user-1") {
                    const err = new Error("Not found");
                    err.statusCode = 404;
                    throw err;
                }
                if (type === "project" && id === "proj-1") return { id };
                if (type === "media" && id === existingMedia.id) return existingMedia;
                if (type === "character") {
                    const found = storedChars.find((c) => c.id === id);
                    if (found) return found;
                }
                const err = new Error("Not found");
                err.statusCode = 404;
                throw err;
            };

            const mediaService = new CharacterMediaService({
                db: mockDb,
                storageService: { deleteByUrl: async () => {} },
                mediaUploadService: { upload: async () => { throw new Error("upload must not be called for existing mediaId"); } },
                assertOwns: mockAssertOwns,
            });
            const generationService = {
                enqueueSheetGeneration: async () => {
                    generationCalled = true;
                    return { taskId: "should-not-run" };
                },
            };
            const realService = new CharacterService({
                db: mockDb,
                mediaService,
                generationService,
                assertOwns: mockAssertOwns,
            });

            const res = await charTools.createCharacter({
                projectId: "proj-1",
                userId: "user-1",
                name: "Vesper",
                description: "Shadow alchemist",
                traits: { hair: "obsidian", eyes: "amber" },
                mediaId: "  m-existing-sheet  ",
                characterService: realService,
            });

            assert.equal(generationCalled, false, "must NOT fall through to AI generation when mediaId is supplied");
            assert.equal(res.status, "completed");
            assert.equal(res.character.name, "Vesper");
            assert.deepEqual(res.character.profile, { traits: { hair: "obsidian", eyes: "amber" } });
            assert.deepEqual(storedChars[0].profile, { traits: { hair: "obsidian", eyes: "amber" } });
            assert.equal(res.character.sheet_media_id, "m-existing-sheet");
            assert.equal(res.media.id, "m-existing-sheet");
            assert.equal(res.media.role, "sheet");
            assert.equal(storedLinks.length, 1);
            assert.equal(storedLinks[0].media_id, "m-existing-sheet");
            assert.equal(storedLinks[0].role, "sheet");

            // Unowned / missing mediaId fails closed BEFORE creating a character row
            const beforeCount = storedChars.length;
            await assert.rejects(
                () =>
                    charTools.createCharacter({
                        projectId: "proj-1",
                        userId: "user-1",
                        name: "Unauthorized Media Char",
                        mediaId: "m-foreign-999",
                        characterService: realService,
                    }),
                (err) => err.statusCode === 404
            );
            assert.equal(storedChars.length, beforeCount, "must not persist orphan character row when mediaId is unowned");
        });

        it("strips speculative unknown properties and rejects non-object traits with CharactersValidationError", async () => {
            await assert.rejects(
                () =>
                    charTools.createCharacter({
                        projectId: "proj-1",
                        userId: "user-1",
                        traits: ["invalid-array"],
                    }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "traits"
            );

            const received = [];
            const fakeService = {
                async createCharacter(payload) {
                    received.push(payload);
                    return { characterId: "char-clean", status: "completed" };
                },
            };

            await charTools.createCharacter({
                projectId: "proj-1",
                userId: "user-1",
                name: "Clean",
                unexpectedExtraField: "should-be-dropped",
                characterService: fakeService,
            });

            assert.equal(received.length, 1);
            assert.equal(Object.prototype.hasOwnProperty.call(received[0], "unexpectedExtraField"), false);
        });
    });

    describe("2. getCharacterById", () => {
        it("rejects with CharactersValidationError when characterId is missing", async () => {
            await assert.rejects(
                () => charTools.getCharacterById({}),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "characterId"
            );

            await assert.rejects(
                () => charTools.getCharacterById({ characterId: "   " }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "characterId"
            );
        });

        it("returns null when character does not exist (trusted internal call without userId)", async () => {
            const charRepo = { findByCharacterId: async () => null };
            const charMediaRepo = { findByCharacter: async () => [] };

            const result = await charTools.getCharacterById({
                characterId: "char-missing",
                characterRepository: charRepo,
                characterMediaRepository: charMediaRepo,
            });

            assert.equal(result, null);
        });

        it("enforces fail-closed ownership via #identity/tools when userId is provided", async () => {
            const charRecord = {
                id: "char-owned-1",
                project_id: "proj-1",
                user_id: "owner-1",
                name: "Lyra",
                description: "Star navigator",
            };
            let repoCalled = false;
            const charRepo = {
                findByCharacterId: async (id) => {
                    repoCalled = true;
                    return id === charRecord.id ? charRecord : null;
                },
            };
            const charMediaRepo = { findByCharacter: async () => [] };

            configureWorkspaceOwnership({
                resolvers: {
                    character: async (id, uid) => (id === charRecord.id && uid === "owner-1" ? charRecord : null),
                },
            });

            await assert.rejects(
                () =>
                    charTools.getCharacterById({
                        characterId: "char-owned-1",
                        userId: "intruder-2",
                        characterRepository: charRepo,
                        characterMediaRepository: charMediaRepo,
                    }),
                (err) => err.statusCode === 404
            );
            assert.equal(repoCalled, false, "must fail closed before reading repository for non-owner");

            const ownedResult = await charTools.getCharacterById({
                characterId: "char-owned-1",
                userId: "owner-1",
                characterRepository: charRepo,
                characterMediaRepository: charMediaRepo,
            });
            assert.equal(ownedResult.id, "char-owned-1");
            assert.equal(ownedResult.name, "Lyra");
            assert.equal(ownedResult.sheet_media_id, null);
            assert.equal(ownedResult.sheet_media_url, null);
            assert.deepEqual(ownedResult.media, []);
        });

        it("hydrates character media via formatCharacterMediaItem and resolveCharacterSheetMedia with zero is_primary or primary_media_* fields", async () => {
            const charRecord = {
                id: "char-42",
                project_id: "proj-42",
                user_id: "user-42",
                name: "Sora",
                description: "Clockwork engineer",
                traits: { goggles: "brass" },
                is_primary: true,
                primary_media_id: "stale-primary",
                primary_media_url: "https://stale.example/primary.png",
            };

            const charRepo = { findByCharacterId: async () => charRecord };
            const charMediaRepo = {
                findByCharacter: async () => [
                    {
                        id: "link-1",
                        character_id: "char-42",
                        media_id: "m-sheet-old",
                        role: "sheet",
                        created_at: "2026-12-01T10:00:00Z",
                    },
                    {
                        id: "link-2",
                        character_id: "char-42",
                        media_id: "m-sheet-new",
                        role: "sheet",
                        created_at: "2026-12-02T10:00:00Z",
                    },
                    {
                        id: "link-3",
                        character_id: "char-42",
                        media_id: "m-sheet-failed",
                        role: "sheet",
                        created_at: "2026-12-03T10:00:00Z",
                    },
                    {
                        id: "link-4",
                        character_id: "char-42",
                        media_id: "m-detail-1",
                        role: "detail",
                        created_at: "2026-12-04T10:00:00Z",
                    },
                ],
            };
            const mediaById = new Map([
                ["m-sheet-old", { id: "m-sheet-old", project_id: "proj-42", url: "https://cdn.example/sheet-old.png", status: "success", width: 1024, height: 1024 }],
                ["m-sheet-new", { id: "m-sheet-new", project_id: "proj-42", url: "https://cdn.example/sheet-new.png", status: "success", width: 1024, height: 1024 }],
                ["m-sheet-failed", { id: "m-sheet-failed", project_id: "proj-42", url: null, status: "failed" }],
                ["m-detail-1", { id: "m-detail-1", project_id: "proj-42", url: "https://cdn.example/detail-1.png", status: "success", width: 512, height: 512 }],
            ]);
            const mediaRepo = {
                findByIds: async (ids) => ids.map((id) => mediaById.get(id)).filter(Boolean),
            };

            const dto = await charTools.getCharacterById({
                characterId: "char-42",
                characterRepository: charRepo,
                characterMediaRepository: charMediaRepo,
                mediaRepository: mediaRepo,
            });

            assert.equal(dto.id, "char-42");
            assert.equal(dto.name, "Sora");
            assert.equal(dto.sheet_media_id, "m-sheet-new");
            assert.equal(dto.sheetMediaId, "m-sheet-new");
            assert.equal(dto.sheet_media_url, "https://cdn.example/sheet-new.png");
            assert.equal(dto.sheetMediaUrl, "https://cdn.example/sheet-new.png");
            assert.equal(dto.media.length, 4);
            assert.deepEqual(
                dto.media.map((m) => ({ id: m.id, role: m.role, url: m.url })),
                [
                    { id: "m-sheet-old", role: "sheet", url: "https://cdn.example/sheet-old.png" },
                    { id: "m-sheet-new", role: "sheet", url: "https://cdn.example/sheet-new.png" },
                    { id: "m-sheet-failed", role: "sheet", url: null },
                    { id: "m-detail-1", role: "detail", url: "https://cdn.example/detail-1.png" },
                ]
            );

            // Zero is_primary / primary_media_* leakage
            for (const forbidden of ["is_primary", "isPrimary", "primary_media_id", "primaryMediaId", "primary_media_url", "primaryMediaUrl"]) {
                assert.equal(Object.prototype.hasOwnProperty.call(dto, forbidden), false, `DTO must not contain ${forbidden}`);
            }
            for (const item of dto.media) {
                assert.equal(Object.prototype.hasOwnProperty.call(item, "is_primary"), false);
                assert.equal(Object.prototype.hasOwnProperty.call(item, "isPrimary"), false);
                assert.ok(item.role === "sheet" || item.role === "detail");
            }
        });
    });

    describe("3. listProjectCharacters", () => {
        it("rejects with CharactersValidationError when projectId is missing", async () => {
            await assert.rejects(
                () => charTools.listProjectCharacters({}),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "projectId"
            );

            await assert.rejects(
                () => charTools.listProjectCharacters({ projectId: "  " }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "projectId"
            );
        });

        it("enforces project ownership via #identity/tools when userId is provided", async () => {
            let repoCalled = false;
            const charRepo = {
                findByProject: async () => {
                    repoCalled = true;
                    return [];
                },
            };

            configureWorkspaceOwnership({
                resolvers: {
                    project: async (id, uid) => (id === "proj-1" && uid === "owner-1" ? { id } : null),
                },
            });

            await assert.rejects(
                () =>
                    charTools.listProjectCharacters({
                        projectId: "proj-1",
                        userId: "intruder-2",
                        characterRepository: charRepo,
                    }),
                (err) => err.statusCode === 404
            );
            assert.equal(repoCalled, false, "must reject non-owner before querying characters");

            const list = await charTools.listProjectCharacters({
                projectId: "proj-1",
                userId: "owner-1",
                characterRepository: charRepo,
                characterMediaRepository: { findByCharacterIds: async () => [] },
            });
            assert.deepEqual(list, []);
            assert.equal(repoCalled, true);
        });

        it("returns hydrated Character DTOs using batch findByCharacterIds and zero is_primary leakage", async () => {
            const charRepo = {
                findByProject: async (pid) => {
                    assert.equal(pid, "proj-9");
                    return [
                        { id: "char-a", project_id: "proj-9", name: "Aria", primary_media_id: "legacy-ignored" },
                        { id: "char-b", project_id: "proj-9", name: "Bram" },
                    ];
                },
            };
            const charMediaRepo = {
                findByCharacterIds: async (ids) => {
                    assert.deepEqual(ids, ["char-a", "char-b"]);
                    return [
                        {
                            character_id: "char-a",
                            media_id: "m-a-sheet",
                            role: "sheet",
                            url: "https://cdn.example/a-sheet.png",
                            status: "success",
                            created_at: "2026-12-01T10:00:00Z",
                        },
                        {
                            character_id: "char-a",
                            media_id: "m-a-detail",
                            role: "detail",
                            url: "https://cdn.example/a-detail.png",
                            status: "success",
                            created_at: "2026-12-02T10:00:00Z",
                        },
                        {
                            character_id: "char-b",
                            media_id: "m-b-detail",
                            role: "detail",
                            url: "https://cdn.example/b-detail.png",
                            status: "success",
                            created_at: "2026-12-02T10:00:00Z",
                        },
                    ];
                },
            };

            const list = await charTools.listProjectCharacters({
                projectId: "proj-9",
                characterRepository: charRepo,
                characterMediaRepository: charMediaRepo,
            });

            assert.equal(list.length, 2);
            assert.equal(list[0].id, "char-a");
            assert.equal(list[0].sheet_media_id, "m-a-sheet");
            assert.equal(list[0].sheet_media_url, "https://cdn.example/a-sheet.png");
            assert.equal(list[0].media.length, 2);
            assert.equal(Object.prototype.hasOwnProperty.call(list[0], "primary_media_id"), false);

            // Character with only detail media has null sheet_media_id / sheet_media_url
            assert.equal(list[1].id, "char-b");
            assert.equal(list[1].sheet_media_id, null);
            assert.equal(list[1].sheet_media_url, null);
            assert.equal(list[1].media.length, 1);
            assert.equal(list[1].media[0].role, "detail");
            assert.equal(Object.prototype.hasOwnProperty.call(list[1].media[0], "is_primary"), false);
        });

        it("falls back to findByCharacter and mediaRepository.findById when batch methods are unavailable", async () => {
            const charRepo = {
                findByProject: async () => [{ id: "char-c", project_id: "proj-10", name: "Cora" }],
            };
            const charMediaRepo = {
                findByCharacter: async (charId) =>
                    charId === "char-c"
                        ? [{ media_id: "m-c-sheet", role: "sheet", created_at: "2026-12-05T00:00:00Z" }]
                        : [],
            };
            const mediaRepo = {
                findById: async (id) =>
                    id === "m-c-sheet"
                        ? { id: "m-c-sheet", project_id: "proj-10", url: "https://cdn.example/c-sheet.png", status: "success" }
                        : null,
            };

            const list = await charTools.listProjectCharacters({
                projectId: "proj-10",
                characterRepository: charRepo,
                characterMediaRepository: charMediaRepo,
                mediaRepository: mediaRepo,
            });

            assert.equal(list.length, 1);
            assert.equal(list[0].sheet_media_id, "m-c-sheet");
            assert.equal(list[0].sheet_media_url, "https://cdn.example/c-sheet.png");
            assert.equal(list[0].media[0].role, "sheet");
        });
    });

    describe("4. updateCharacter", () => {
        it("rejects with CharactersValidationError when characterId, userId, or updates is invalid", async () => {
            await assert.rejects(
                () => charTools.updateCharacter({ userId: "user-1", updates: { name: "New" } }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "characterId"
            );

            await assert.rejects(
                () => charTools.updateCharacter({ characterId: "char-1", updates: { name: "New" } }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "userId"
            );

            await assert.rejects(
                () => charTools.updateCharacter({ characterId: "char-1", userId: "user-1", updates: ["invalid"] }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "updates"
            );
        });

        it("delegates cleanly to configured CharacterService.updateCharacter", async () => {
            const calls = [];
            configureCharacters({
                characterService: {
                    async updateCharacter(args) {
                        calls.push(args);
                        return { character: { id: args.characterId, name: args.updates.name } };
                    },
                },
            });

            const res = await charTools.updateCharacter({
                characterId: "char-1",
                userId: "user-1",
                updates: { name: "Aria Updated", description: "Updated bio", traits: { cloak: "crimson" } },
            });

            assert.equal(res.character.id, "char-1");
            assert.equal(res.character.name, "Aria Updated");
            assert.deepEqual(calls, [
                {
                    characterId: "char-1",
                    updates: { name: "Aria Updated", description: "Updated bio", traits: { cloak: "crimson" } },
                    userId: "user-1",
                },
            ]);
        });
    });

    describe("5. deleteCharacter", () => {
        it("rejects with CharactersValidationError when characterId or userId is missing", async () => {
            await assert.rejects(
                () => charTools.deleteCharacter({ userId: "user-1" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "characterId"
            );

            await assert.rejects(
                () => charTools.deleteCharacter({ characterId: "char-1", userId: "" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "userId"
            );
        });

        it("delegates cleanly to CharacterService.deleteCharacter and reaps orphan media", async () => {
            const deletedIds = [];
            const storageDeletes = [];
            const mockDb = {
                characters: {
                    findByCharacterId: async (id) =>
                        id === "char-del-1" ? { id: "char-del-1", user_id: "user-1", project_id: "proj-1" } : null,
                    deleteById: async (id) => {
                        deletedIds.push(id);
                    },
                },
                characterMedia: {
                    findByCharacter: async () => [{ media_id: "m-orphan-1", role: "sheet" }],
                    unlinkAndReapOrphan: async () => ({
                        unlinked: true,
                        is_orphan: true,
                        storage_url: "https://cdn.example/orphan.png",
                    }),
                },
            };
            const mockAssertOwns = async (_type, id, uid) => {
                if (id === "char-del-1" && uid === "user-1") return { id };
                const err = new Error("Not found");
                err.statusCode = 404;
                throw err;
            };
            const storageService = {
                deleteByUrl: async (url) => {
                    storageDeletes.push(url);
                },
            };
            const mediaService = new CharacterMediaService({
                db: mockDb,
                storageService,
                mediaUploadService: { upload: async () => ({ uploaded: [] }) },
                assertOwns: mockAssertOwns,
            });
            const realService = new CharacterService({
                db: mockDb,
                storageService,
                mediaService,
                assertOwns: mockAssertOwns,
            });

            await assert.rejects(
                () => charTools.deleteCharacter({ characterId: "char-del-1", userId: "intruder", characterService: realService }),
                (err) => err.statusCode === 404
            );

            const res = await charTools.deleteCharacter({
                characterId: "char-del-1",
                userId: "user-1",
                characterService: realService,
            });

            assert.equal(res.characterId, "char-del-1");
            assert.equal(res.unlinkedMediaCount, 1);
            assert.equal(res.deletedOrphanCount, 1);
            assert.deepEqual(deletedIds, ["char-del-1"]);
            assert.deepEqual(storageDeletes, ["https://cdn.example/orphan.png"]);
        });
    });

    describe("6. addCharacterMedia", () => {
        it("rejects with CharactersValidationError for missing characterId, missing userId, missing media source, or invalid role", async () => {
            await assert.rejects(
                () => charTools.addCharacterMedia({ userId: "user-1", mediaId: "m-1" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "characterId"
            );

            await assert.rejects(
                () => charTools.addCharacterMedia({ characterId: "char-1", mediaId: "m-1" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "userId"
            );

            await assert.rejects(
                () => charTools.addCharacterMedia({ characterId: "char-1", userId: "user-1" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400
            );

            await assert.rejects(
                () => charTools.addCharacterMedia({ characterId: "char-1", userId: "user-1", mediaId: "m-1", role: "primary" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "role"
            );
        });

        it("delegates detail role (default) to addMediaToCharacter and sheet role to setCharacterSheetMedia", async () => {
            const detailCalls = [];
            const sheetCalls = [];
            configureCharacters({
                characterService: {
                    async addMediaToCharacter(args) {
                        detailCalls.push(args);
                        return { ok: true, media: { id: args.mediaId, role: "detail" } };
                    },
                    async setCharacterSheetMedia(args) {
                        sheetCalls.push(args);
                        return { ok: true, media: { id: args.mediaId, role: "sheet" } };
                    },
                },
            });

            const detailRes = await charTools.addCharacterMedia({
                characterId: "char-1",
                userId: "user-1",
                mediaId: "m-detail-1",
                projectId: "proj-1",
            });
            assert.equal(detailRes.ok, true);
            assert.equal(detailRes.media.role, "detail");
            assert.deepEqual(detailCalls, [
                {
                    characterId: "char-1",
                    userId: "user-1",
                    file: null,
                    mediaId: "m-detail-1",
                    imageUrl: null,
                    projectId: "proj-1",
                },
            ]);

            const sheetRes = await charTools.addCharacterMedia({
                characterId: "char-1",
                userId: "user-1",
                mediaId: "m-sheet-1",
                role: "sheet",
                projectId: "proj-1",
            });
            assert.equal(sheetRes.ok, true);
            assert.equal(sheetRes.media.role, "sheet");
            assert.deepEqual(sheetCalls, [
                {
                    characterId: "char-1",
                    userId: "user-1",
                    file: null,
                    mediaId: "m-sheet-1",
                    imageUrl: null,
                    projectId: "proj-1",
                },
            ]);
        });

        it("enforces the 5-detail-media quota and pure role semantics end-to-end with real CharacterService", async () => {
            const charRecord = { id: "char-q-1", project_id: "proj-1", user_id: "user-1" };
            const mediaStore = [];
            for (let i = 1; i <= 7; i++) {
                mediaStore.push({
                    id: `m-${i}`,
                    project_id: "proj-1",
                    user_id: "user-1",
                    url: `https://cdn.example/img-${i}.png`,
                    status: "success",
                });
            }
            const charMediaStore = [];
            const mockDb = {
                characters: { findByCharacterId: async (id) => (id === charRecord.id ? charRecord : null) },
                media: { findById: async (id) => mediaStore.find((m) => m.id === id) || null },
                characterMedia: {
                    findByCharacter: async (cid) => charMediaStore.filter((r) => r.character_id === cid),
                    attachMedia: async ({ characterId, mediaId, role, maxAllowed }) => {
                        const count = charMediaStore.filter((r) => r.character_id === characterId && r.role === role).length;
                        if (maxAllowed !== null && maxAllowed !== undefined && count >= maxAllowed) {
                            const err = new Error(`Maximum ${maxAllowed} detail images allowed`);
                            err.code = "23514";
                            err.hint = "character_media_quota_exceeded";
                            throw err;
                        }
                        const link = { character_id: characterId, media_id: mediaId, role, created_at: new Date().toISOString() };
                        charMediaStore.push(link);
                        return { ...link, is_existing: false };
                    },
                },
            };
            const mockAssertOwns = async (type, id, uid) => {
                if (uid !== "user-1") {
                    const err = new Error("Not found");
                    err.statusCode = 404;
                    throw err;
                }
                if (type === "character" && id === charRecord.id) return charRecord;
                if (type === "media") {
                    const m = mediaStore.find((x) => x.id === id);
                    if (m) return m;
                }
                const err = new Error("Not found");
                err.statusCode = 404;
                throw err;
            };
            const mediaService = new CharacterMediaService({
                db: mockDb,
                storageService: { deleteByUrl: async () => {} },
                mediaUploadService: { upload: async () => ({ uploaded: [] }) },
                assertOwns: mockAssertOwns,
            });
            const realService = new CharacterService({
                db: mockDb,
                mediaService,
                assertOwns: mockAssertOwns,
            });

            // Attach 5 detail images cleanly
            for (let i = 1; i <= 5; i++) {
                const res = await charTools.addCharacterMedia({
                    characterId: charRecord.id,
                    userId: "user-1",
                    mediaId: `m-${i}`,
                    role: "detail",
                    characterService: realService,
                });
                assert.equal(res.ok, true);
                assert.equal(res.media.role, "detail");
                assert.equal(Object.prototype.hasOwnProperty.call(res.media, "is_primary"), false);
            }

            // 6th detail image must be rejected by detail quota
            await assert.rejects(
                () =>
                    charTools.addCharacterMedia({
                        characterId: charRecord.id,
                        userId: "user-1",
                        mediaId: "m-6",
                        role: "detail",
                        characterService: realService,
                    }),
                (err) => err.statusCode === 400 && err.errorCode === "LIMIT_EXCEEDED"
            );

            // Adding a sheet media still succeeds independently of the detail quota
            const sheetRes = await charTools.addCharacterMedia({
                characterId: charRecord.id,
                userId: "user-1",
                mediaId: "m-7",
                role: "sheet",
                characterService: realService,
            });
            assert.equal(sheetRes.ok, true);
            assert.equal(sheetRes.media.role, "sheet");
            assert.equal(Object.prototype.hasOwnProperty.call(sheetRes.media, "is_primary"), false);
        });
    });

    describe("7. removeCharacterMedia", () => {
        it("rejects with CharactersValidationError when characterId, mediaId, or userId is missing", async () => {
            await assert.rejects(
                () => charTools.removeCharacterMedia({ mediaId: "m-1", userId: "user-1" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "characterId"
            );

            await assert.rejects(
                () => charTools.removeCharacterMedia({ characterId: "char-1", userId: "user-1" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "mediaId"
            );

            await assert.rejects(
                () => charTools.removeCharacterMedia({ characterId: "char-1", mediaId: "m-1" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "userId"
            );
        });

        it("delegates cleanly to CharacterService.removeMediaFromCharacter (detail-only legacy compat) while CharacterMediaService.removeMedia unlinks BOTH sheet and detail roles", async () => {
            const charRecord = { id: "char-rm-1", project_id: "proj-1", user_id: "user-1" };
            const charMediaStore = [
                { character_id: "char-rm-1", media_id: "m-detail", role: "detail" },
                { character_id: "char-rm-1", media_id: "m-sheet", role: "sheet" },
            ];
            const deletedStorageUrls = [];
            const mockDb = {
                characters: { findByCharacterId: async (id) => (id === charRecord.id ? charRecord : null) },
                media: {
                    findById: async (id) => ({ id, url: `https://cdn.example/${id}.png`, step_id: "upload", status: "success" }),
                },
                characterMedia: {
                    findByCharacter: async (cid) => charMediaStore.filter((r) => r.character_id === cid),
                    findByMedia: async (mid) => charMediaStore.filter((r) => r.media_id === mid),
                    unlinkAndReapOrphan: async (cid, mid, role) => {
                        const idx = charMediaStore.findIndex(
                            (r) => r.character_id === cid && r.media_id === mid && (!role || r.role === role)
                        );
                        if (idx === -1) return { unlinked: false, is_orphan: false, storage_url: null };
                        charMediaStore.splice(idx, 1);
                        return { unlinked: true, is_orphan: true, storage_url: `https://cdn.example/${mid}.png` };
                    },
                },
            };
            const mockAssertOwns = async (_type, id, uid) => {
                if (id === charRecord.id && uid === "user-1") return charRecord;
                const err = new Error("Not found");
                err.statusCode = 404;
                throw err;
            };
            const storageService = {
                deleteByUrl: async (url) => {
                    deletedStorageUrls.push(url);
                },
            };
            const mediaService = new CharacterMediaService({
                db: mockDb,
                storageService,
                mediaUploadService: { upload: async () => ({ uploaded: [] }) },
                assertOwns: mockAssertOwns,
            });
            const realService = new CharacterService({
                db: mockDb,
                storageService,
                mediaService,
                assertOwns: mockAssertOwns,
            });

            // Non-owner rejected
            await assert.rejects(
                () =>
                    charTools.removeCharacterMedia({
                        characterId: "char-rm-1",
                        mediaId: "m-detail",
                        userId: "intruder",
                        characterService: realService,
                    }),
                (err) => err.statusCode === 404
            );

            // Legacy removeCharacterMedia -> removeDetailMedia still guards detail-only
            await assert.rejects(
                () =>
                    charTools.removeCharacterMedia({
                        characterId: "char-rm-1",
                        mediaId: "m-sheet",
                        userId: "user-1",
                        characterService: realService,
                    }),
                (err) => err.statusCode === 400 && err.errorCode === "INVALID_OPERATION"
            );

            // Detail media removed and orphan storage reaped while sheet_media_id remains intact
            const detailRes = await charTools.removeCharacterMedia({
                characterId: "char-rm-1",
                mediaId: "m-detail",
                userId: "user-1",
                characterService: realService,
            });
            assert.equal(detailRes.ok, true);
            assert.equal(detailRes.unlinked, true);
            assert.equal(detailRes.media_reaped, true);
            assert.equal(detailRes.sheet_media_id, "m-sheet");
            assert.deepEqual(deletedStorageUrls, ["https://cdn.example/m-detail.png"]);
            assert.equal(charMediaStore.length, 1);
            assert.equal(charMediaStore[0].media_id, "m-sheet");

            // Generalized v1 removeMedia unlinks sheet media cleanly -> sheet_media_id becomes null
            const sheetRes = await mediaService.removeMedia({
                characterId: "char-rm-1",
                mediaId: "m-sheet",
                userId: "user-1",
            });
            assert.deepEqual(sheetRes, {
                character_id: "char-rm-1",
                media_id: "m-sheet",
                unlinked: true,
                media_reaped: true,
                sheet_media_id: null,
            });
            assert.deepEqual(deletedStorageUrls, [
                "https://cdn.example/m-detail.png",
                "https://cdn.example/m-sheet.png",
            ]);
            assert.equal(charMediaStore.length, 0);
        });
    });

    describe("8. setCharacterSheetMedia", () => {
        it("rejects with CharactersValidationError when characterId, userId, or media source is missing", async () => {
            await assert.rejects(
                () => charTools.setCharacterSheetMedia({ userId: "user-1", mediaId: "m-1" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "characterId"
            );

            await assert.rejects(
                () => charTools.setCharacterSheetMedia({ characterId: "char-1", mediaId: "m-1" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400 && err.field === "userId"
            );

            await assert.rejects(
                () => charTools.setCharacterSheetMedia({ characterId: "char-1", userId: "user-1" }),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400
            );
        });

        it("delegates cleanly to CharacterService.setCharacterSheetMedia with pure role=sheet semantics and zero is_primary", async () => {
            const charRecord = { id: "char-sh-1", project_id: "proj-1", user_id: "user-1" };
            const mediaRecord = {
                id: "m-promote-1",
                project_id: "proj-1",
                user_id: "user-1",
                url: "https://cdn.example/promoted-sheet.png",
                status: "success",
            };
            const attachCalls = [];
            const mockDb = {
                characters: { findByCharacterId: async (id) => (id === charRecord.id ? charRecord : null) },
                media: { findById: async (id) => (id === mediaRecord.id ? mediaRecord : null) },
                characterMedia: {
                    attachMedia: async (args) => {
                        attachCalls.push(args);
                        return { character_id: args.characterId, media_id: args.mediaId, role: args.role, is_existing: false };
                    },
                },
            };
            const mockAssertOwns = async (type, id, uid) => {
                if (uid !== "user-1") {
                    const err = new Error("Not found");
                    err.statusCode = 404;
                    throw err;
                }
                if (type === "character" && id === charRecord.id) return charRecord;
                if (type === "media" && id === mediaRecord.id) return mediaRecord;
                const err = new Error("Not found");
                err.statusCode = 404;
                throw err;
            };
            const mediaService = new CharacterMediaService({
                db: mockDb,
                storageService: { deleteByUrl: async () => {} },
                mediaUploadService: { upload: async () => ({ uploaded: [] }) },
                assertOwns: mockAssertOwns,
            });
            const realService = new CharacterService({
                db: mockDb,
                mediaService,
                assertOwns: mockAssertOwns,
            });

            const res = await charTools.setCharacterSheetMedia({
                characterId: charRecord.id,
                userId: "user-1",
                mediaId: mediaRecord.id,
                projectId: "proj-1",
                characterService: realService,
            });

            assert.equal(res.ok, true);
            assert.equal(res.url, "https://cdn.example/promoted-sheet.png");
            assert.equal(res.media.role, "sheet");
            assert.equal(res.media.mediaRole, "sheet");
            assert.equal(Object.prototype.hasOwnProperty.call(res.media, "is_primary"), false);
            assert.equal(Object.prototype.hasOwnProperty.call(res.media, "isPrimary"), false);
            assert.deepEqual(attachCalls, [
                {
                    characterId: charRecord.id,
                    mediaId: mediaRecord.id,
                    role: "sheet",
                    maxAllowed: null,
                },
            ]);
        });
    });
});
