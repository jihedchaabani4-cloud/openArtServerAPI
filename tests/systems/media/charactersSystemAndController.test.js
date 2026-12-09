import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import * as mediaToolsNamespace from "#media/tools";
import * as mediaApiNamespace from "#media/api";
import {
    configureCharacters,
    getCharacterPromptContext,
    validateCharacterExists,
    CharacterRepository,
    CharacterMediaRepository,
    CharacterService,
    CharacterMediaService,
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
} from "#media/tools";
import { charactersRouter } from "#media/api";
import { characterRepository } from "../../../src/systems/media/internal/characters/db/CharacterRepository.js";
import { CHARACTER_MAX_DETAIL_MEDIA } from "../../../src/systems/media/internal/characters/services/CharacterMediaService.js";
import { CharacterGenerationService } from "../../../src/systems/media/internal/characters/services/CharacterGenerationService.js";
import {
    createCharacter,
    generateCharacterSheet,
    generateCharacterDescription,
    updateCharacter,
    deleteCharacter,
    addMediaToCharacter,
    removeMediaFromCharacter,
    setCharacterSheetMedia,
    uploadCharacterMedia,
} from "../../../src/systems/media/internal/characters/controllers/characterController.js";
import { characterService } from "../../../src/container.js";
import { safePublicRouteError } from "#shared";
import { randomUUID } from "node:crypto";

// ─── Source: charactersSystem.test.js ───
{
describe("Media Characters Module (#media/tools & #media/api)", () => {
    describe("0. Sealed Public Surface Contract", () => {
        it("exposes charactersRouter on #media/api with zero leaked character handlers or default export", () => {
            assert.equal(typeof mediaApiNamespace.charactersRouter, "function");
            assert.equal(mediaApiNamespace.charactersRouter, charactersRouter);

            const forbiddenApiExports = [
                "createCharacter",
                "generateCharacterSheet",
                "generateCharacterDescription",
                "updateCharacter",
                "deleteCharacter",
                "addMediaToCharacter",
                "removeMediaFromCharacter",
                "setCharacterSheetMedia",
                "uploadCharacterMedia",
                "default",
            ];

            for (const name of forbiddenApiExports) {
                assert.equal(
                    mediaApiNamespace[name],
                    undefined,
                    `#media/api must not export "${name}"`
                );
            }
        });

        it("exposes the 14 canonical character exports on #media/tools with zero leaked character internals or default export", () => {
            const expectedCharacterExports = [
                "CharacterMediaRepository",
                "CharacterMediaService",
                "CharacterRepository",
                "CharacterService",
                "CharactersConflictError",
                "CharactersError",
                "CharactersNotFoundError",
                "CharactersUnauthorizedError",
                "CharactersValidationError",
                "configureCharacters",
                "formatCharacterMediaItem",
                "getCharacterPromptContext",
                "resolveCharacterSheetMedia",
                "validateCharacterExists",
            ].sort();

            for (const name of expectedCharacterExports) {
                assert.notEqual(
                    mediaToolsNamespace[name],
                    undefined,
                    `#media/tools must export "${name}"`
                );
            }

            const forbiddenToolsExports = [
                "CharacterGenerationService",
                "CHARACTER_MAX_DETAIL_MEDIA",
                "characterRepository",
                "characterMediaRepository",
                "extractValidHttpUrls",
                "default",
            ];

            for (const name of forbiddenToolsExports) {
                assert.equal(
                    mediaToolsNamespace[name],
                    undefined,
                    `#media/tools must not export "${name}"`
                );
            }
        });
    });
    describe("1. Exported Error Hierarchy", () => {
        it("CharactersError inherits from AppError with 500 status", () => {
            const err = new CharactersError("CHAR_ERR", "Characters system failure");
            assert.equal(err.statusCode, 500);
            assert.equal(err.code, "CHAR_ERR");
        });

        it("CharactersValidationError sets 400 status and field context", () => {
            const err = new CharactersValidationError("Invalid characterId", { field: "characterId" });
            assert.equal(err.statusCode, 400);
            assert.equal(err.field, "characterId");
        });

        it("CharactersNotFoundError sets 404 status and characterId context", () => {
            const err = new CharactersNotFoundError("Character not found", { characterId: "char-123" });
            assert.equal(err.statusCode, 404);
            assert.equal(err.characterId, "char-123");
        });

        it("CharactersConflictError sets 409 status", () => {
            const err = new CharactersConflictError("Character detail limit reached");
            assert.equal(err.statusCode, 409);
        });

        it("CharactersUnauthorizedError sets 403 status", () => {
            const err = new CharactersUnauthorizedError("Access denied", { characterId: "char-123", userId: "user-456" });
            assert.equal(err.statusCode, 403);
        });
    });

    describe("2. Tools Interface (#media/tools)", () => {
        it("getCharacterPromptContext throws CharactersValidationError if characterId is missing", async () => {
            await assert.rejects(
                async () => getCharacterPromptContext({}),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400
            );
        });

        it("getCharacterPromptContext throws CharactersNotFoundError if character does not exist", async () => {
            // Mock characterRepository.findByCharacterId to return null
            const origFind = characterRepository.findByCharacterId;
            characterRepository.findByCharacterId = async () => null;

            try {
                await assert.rejects(
                    async () => getCharacterPromptContext({ characterId: "nonexistent-char-uuid" }),
                    (err) => err instanceof CharactersNotFoundError && err.statusCode === 404
                );
            } finally {
                characterRepository.findByCharacterId = origFind;
            }
        });

        it("getCharacterPromptContext returns formatted context when character exists", async () => {
            const mockChar = {
                id: "char-uuid-001",
                workflow_id: null,
                name: "Aria Thorne",
                description: "An ethereal sorceress with silver hair and amethyst eyes.",
                traits: { hair: "silver", eyes: "amethyst", archetype: "sorceress" },
            };

            const origFind = characterRepository.findByCharacterId;
            characterRepository.findByCharacterId = async () => mockChar;

            const mockCharMediaRepo = {
                findByCharacter: async (charId) => {
                    assert.equal(charId, "char-uuid-001");
                    return [
                        { id: "m-1", url: "https://storage.cdn/aria-1.png", status: "success", role: "sheet", created_at: "2026-12-01T10:00:00Z" },
                        { id: "m-2", url: "https://storage.cdn/aria-2.png", status: "success", role: "detail", created_at: "2026-12-01T11:00:00Z" },
                    ];
                },
            };

            try {
                const context = await getCharacterPromptContext({
                    characterId: "char-uuid-001",
                    characterMediaRepository: mockCharMediaRepo,
                });
                assert.equal(context.name, "Aria Thorne");
                assert.equal(context.description, "An ethereal sorceress with silver hair and amethyst eyes.");
                assert.deepEqual(context.traits, { hair: "silver", eyes: "amethyst", archetype: "sorceress" });
                assert.deepEqual(context.referenceMediaUrls, [
                    "https://storage.cdn/aria-1.png",
                    "https://storage.cdn/aria-2.png",
                ]);
            } finally {
                characterRepository.findByCharacterId = origFind;
            }
        });

        it("getCharacterPromptContext resolves real visual URLs from character_media prioritizing newest sheet (created_at DESC) over older sheets & detail, filtering non-success rows", async () => {
            const mockChar = {
                id: "char-cm-001",
                workflow_id: null,
                name: "Kaelen",
                description: "Armored desert ranger",
                traits: { cloak: "sandstone" },
            };

            const mockCharMediaRepo = {
                findByCharacter: async (charId) => {
                    assert.equal(charId, "char-cm-001");
                    return [
                        { id: "m-sheet-old", url: "https://cdn.art/kaelen-sheet-old.png", status: "success", role: "sheet", created_at: "2026-12-01T08:00:00Z" },
                        { id: "m-failed", url: "https://cdn.art/failed.png", status: "failed", role: "sheet", created_at: "2026-12-04T08:00:00Z" },
                        { id: "m-proc", url: null, status: "processing", role: "detail", created_at: "2026-12-02T08:00:00Z" },
                        { id: "m-bad-scheme", url: "s3://bucket/private.png", status: "success", role: "detail", created_at: "2026-12-02T09:00:00Z" },
                        { id: "m-detail-1", url: "https://cdn.art/kaelen-detail-1.png", status: "success", role: "detail", created_at: "2026-12-02T10:00:00Z" },
                        { id: "m-sheet-newest", url: "https://cdn.art/kaelen-sheet.png", status: "success", role: "sheet", created_at: "2026-12-03T10:00:00Z" },
                        { id: "m-dup-sheet", url: "https://cdn.art/kaelen-sheet.png", status: "success", role: "detail", created_at: "2026-12-03T11:00:00Z" },
                    ];
                },
            };

            const origFind = characterRepository.findByCharacterId;
            characterRepository.findByCharacterId = async () => mockChar;

            try {
                const context = await getCharacterPromptContext({
                    characterId: "char-cm-001",
                    characterMediaRepository: mockCharMediaRepo,
                });
                assert.equal(context.id, "char-cm-001");
                assert.equal(context.characterId, "char-cm-001");
                assert.equal(context.workflowId, null);
                assert.equal(context.name, "Kaelen");
                assert.deepEqual(context.referenceMediaUrls, [
                    "https://cdn.art/kaelen-sheet.png",
                    "https://cdn.art/kaelen-sheet-old.png",
                    "https://cdn.art/kaelen-detail-1.png",
                ]);
                assert.deepEqual(context.sheetImages, [
                    "https://cdn.art/kaelen-sheet.png",
                    "https://cdn.art/kaelen-sheet-old.png",
                ]);
                assert.deepEqual(context.detailImages, [
                    "https://cdn.art/kaelen-detail-1.png",
                ]);
            } finally {
                characterRepository.findByCharacterId = origFind;
            }
        });

        it("validateCharacterExists throws CharactersValidationError if characterId is missing", async () => {
            await assert.rejects(
                async () => validateCharacterExists({}),
                (err) => err instanceof CharactersValidationError && err.statusCode === 400
            );
        });

        it("validateCharacterExists returns true when character exists", async () => {
            const origFind = characterRepository.findByCharacterId;
            characterRepository.findByCharacterId = async () => ({ id: "char-001" });

            try {
                const exists = await validateCharacterExists({ characterId: "char-001" });
                assert.equal(exists, true);
            } finally {
                characterRepository.findByCharacterId = origFind;
            }
        });

        it("exports canonical service classes and configuration hook while internal helpers stay private", () => {
            assert.equal(typeof configureCharacters, "function");
            assert.ok(CharacterService);
            assert.ok(CharacterMediaService);
            assert.ok(CharacterRepository);
            assert.ok(CharacterGenerationService);
            assert.equal(CHARACTER_MAX_DETAIL_MEDIA, 5);
            assert.ok(characterRepository);
        });

        it("service configuration guards throw typed CharactersError instances with preserved messages", () => {
            assert.throws(
                () => new CharacterService({}),
                (err) => err instanceof CharactersError && err.statusCode === 500 && err.message.includes("CharacterService requires mediaService")
            );
            assert.throws(
                () => new CharacterMediaService({ db: {} }),
                (err) => err instanceof CharactersError && err.statusCode === 500 && err.message.includes("CharacterMediaService requires storageService")
            );
        });
    });

    describe("3. HTTP API Gateway (#media/api)", () => {
        it("exports an Express router with character routes", () => {
            assert.ok(charactersRouter);
            assert.ok(Array.isArray(charactersRouter.stack));

            const routes = charactersRouter.stack
                .filter((layer) => layer.route)
                .map((layer) => ({
                    path: layer.route.path,
                    methods: Object.keys(layer.route.methods),
                }));

            const paths = routes.map((r) => r.path);
            assert.ok(paths.includes("/create"));
            assert.ok(paths.includes("/"));
            assert.ok(paths.includes("/character"));
            assert.ok(paths.includes("/generate-description"));
            assert.ok(paths.includes("/:characterId"));
            assert.ok(paths.includes("/:characterId/generate-sheet"));
            assert.ok(paths.includes("/:characterId/media"));
            assert.ok(paths.includes("/:characterId/media/:mediaId"));
            assert.ok(paths.includes("/:characterId/sheet-media"));
            assert.ok(paths.includes("/:characterId/upload"));
        });
    });
});
}

// ─── Source: controllerErrorMaskingBoundary.test.js ───
{
/**
 * Boundary tests: direct controller 5xx error masking (character controller).
 *
 * Proves the direct `res.status(...).json({ message: err.message })` catch
 * blocks in controllers/characterController.js never expose internal
 * exception details to clients:
 *   1. Unexpected 5xx errors are masked to the generic public message
 *      "Internal server error" + errorCode INTERNAL_ERROR.
 *   2. Intentional public 4xx messages/errorCodes pass through unchanged
 *      (additive errorCode only).
 *   3. The documented INSUFFICIENT_CREDITS -> 402 contract on
 *      generateCharacterSheet is preserved through the mapping.
 *   4. generateCharacterDescription stays masked (regression guard for the
 *      pre-existing safe handler).
 *
 * Pattern mirrors workflowMediaScopedDeletionBoundary: handlers are invoked
 * directly with fake req/res; the container services are stubbed per test
 * and restored in finally, so no network or real database is touched.
 */

function leakyError() {
    return new Error("connect ECONNREFUSED 10.0.0.4:5432 credential=sk-internal-77");
}

function makeStubThrow(service, method, err) {
    const original = service[method];
    service[method] = async () => { throw err; };
    return () => { service[method] = original; };
}

function fakeRes() {
    return {
        statusCode: null,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
    };
}

function fakeReq(overrides = {}) {
    return {
        params: {},
        query: {},
        body: {},
        user: { id: "user-1" },
        headers: {},
        ...overrides,
    };
}

describe("Controller 5xx masking boundary (character controller)", () => {
    const maskedCases = [
        { name: "createCharacter", method: "createCharacter", handler: createCharacter, req: { body: { project_id: "proj-1", name: "Character" } } },
        { name: "generateCharacterSheet", method: "generateCharacterSheet", handler: generateCharacterSheet, req: { params: { characterId: "char-1" } } },
        { name: "updateCharacter", method: "updateCharacter", handler: updateCharacter, req: { params: { characterId: "char-1" } } },
        { name: "deleteCharacter", method: "deleteCharacter", handler: deleteCharacter, req: { params: { characterId: "char-1" } } },
        { name: "addMediaToCharacter", method: "addMediaToCharacter", handler: addMediaToCharacter, req: { params: { characterId: "char-1" }, body: { mediaId: "media-1" } } },
        { name: "removeMediaFromCharacter", method: "removeMediaFromCharacter", handler: removeMediaFromCharacter, req: { params: { characterId: "char-1", mediaId: "media-1" } } },
        { name: "setCharacterSheetMedia", method: "setCharacterSheetMedia", handler: setCharacterSheetMedia, req: { params: { characterId: "char-1" }, body: { mediaId: "media-1" } } },
        { name: "uploadCharacterMedia (sheet default)", method: "setCharacterSheetMedia", handler: uploadCharacterMedia, req: { params: { characterId: "char-1" } } },
        { name: "uploadCharacterMedia (detail)", method: "addMediaToCharacter", handler: uploadCharacterMedia, req: { params: { characterId: "char-1" }, body: { type: "detail" } } },
    ];

    for (const sample of maskedCases) {
        it(`masks internal 5xx details in ${sample.name}`, async () => {
            const err = leakyError();
            const restore = makeStubThrow(sample.service || characterService, sample.method, err);
            try {
                const res = fakeRes();
                await sample.handler(fakeReq(sample.req), res);

                assert.equal(res.statusCode, 500);
                assert.equal(res.body.ok, false);
                assert.equal(res.body.message, "Internal server error");
                assert.equal(res.body.errorCode, "INTERNAL_ERROR");

                const serialized = JSON.stringify(res.body);
                assert.ok(!serialized.includes("ECONNREFUSED"), "must not leak connection details");
                assert.ok(!serialized.includes("sk-internal-77"), "must not leak credential-looking fragments");
            } finally {
                restore();
            }
        });
    }

    it("preserves intentional public 4xx messages and errorCodes", async () => {
        const err = Object.assign(new Error("Character not found"), {
            statusCode: 404,
            errorCode: "CHARACTER_NOT_FOUND",
        });
        const restore = makeStubThrow(characterService, "deleteCharacter", err);
        try {
            const res = fakeRes();
            await deleteCharacter(fakeReq({ params: { characterId: "char-1" } }), res);

            assert.equal(res.statusCode, 404);
            assert.equal(res.body.ok, false);
            assert.equal(res.body.message, "Character not found");
            assert.equal(res.body.errorCode, "CHARACTER_NOT_FOUND");
        } finally {
            restore();
        }
    });

    it("preserves the INSUFFICIENT_CREDITS -> 402 contract on generateCharacterSheet", async () => {
        const err = Object.assign(new Error("Not enough credits"), { code: "INSUFFICIENT_CREDITS" });
        const restore = makeStubThrow(characterService, "generateCharacterSheet", err);
        try {
            const res = fakeRes();
            await generateCharacterSheet(fakeReq({ params: { characterId: "char-1" } }), res);

            assert.equal(res.statusCode, 402);
            assert.equal(res.body.ok, false);
            assert.equal(res.body.message, "Not enough credits");
            assert.notEqual(res.body.errorCode, "INTERNAL_ERROR");
        } finally {
            restore();
        }
    });

    it("keeps generateCharacterDescription masked on 5xx (regression guard)", async () => {
        const restore = makeStubThrow(characterService, "generateDescription", leakyError());
        try {
            const res = fakeRes();
            await generateCharacterDescription(fakeReq(), res);

            assert.equal(res.statusCode, 500);
            assert.equal(res.body.ok, false);
            assert.equal(res.body.message, "An unexpected error occurred. Please try again later.");
            assert.equal(res.body.code, "INTERNAL_ERROR");

            const serialized = JSON.stringify(res.body);
            assert.ok(!serialized.includes("ECONNREFUSED"), "must not leak connection details");
            assert.ok(!serialized.includes("sk-internal-77"), "must not leak credential-looking fragments");
        } finally {
            restore();
        }
    });
});

describe("safePublicRouteError mapping", () => {
    it("masks 5xx payloads to the generic public contract", () => {
        const mapped = safePublicRouteError(new Error("connect ECONNREFUSED 10.0.0.4:5432"));
        assert.equal(mapped.statusCode, 500);
        assert.equal(mapped.errorCode, "INTERNAL_ERROR");
        assert.equal(mapped.publicMessage, "Internal server error");
    });

    it("keeps 4xx messages with errorCode passthrough and canonical defaults", () => {
        const withCode = safePublicRouteError(Object.assign(new Error("Folder not found"), { errorCode: "FOLDER_NOT_FOUND", statusCode: 404 }));
        assert.equal(withCode.statusCode, 404);
        assert.equal(withCode.errorCode, "FOLDER_NOT_FOUND");
        assert.equal(withCode.publicMessage, "Folder not found");

        const bare = safePublicRouteError(Object.assign(new Error("Input rejected"), { statusCode: 400 }));
        assert.equal(bare.errorCode, "APP_ERROR");
        assert.equal(bare.publicMessage, "Input rejected");
    });

    it("honors an explicit statusCode override (e.g. INSUFFICIENT_CREDITS -> 402)", () => {
        const mapped = safePublicRouteError(new Error("Not enough credits"), { statusCode: 402 });
        assert.equal(mapped.statusCode, 402);
        assert.equal(mapped.errorCode, "APP_ERROR");
        assert.equal(mapped.publicMessage, "Not enough credits");

        const masked = safePublicRouteError(new Error("boom"), { statusCode: 503 });
        assert.equal(masked.statusCode, 503);
        assert.equal(masked.errorCode, "INTERNAL_ERROR");
        assert.equal(masked.publicMessage, "Internal server error");
    });
});
}

// ─── Source: characterSheetAssetBug.test.js ───
{
process.env.NODE_ENV = "test";


function setupBugHarness() {
    const workflows = new Map();
    const media = new Map();
    const workflowMedia = [];
    const characterMedia = [];
    const characters = new Map();

    const db = {
        characters: {
            findByCharacterId: async (id) => {
                for (const c of characters.values()) {
                    if (c.id === id || c.workflow_id === id) return c;
                }
                return null;
            },
            findById: async (id) => characters.get(id) || null,
            updateCharacterFields: async (id, fields) => {
                const c = characters.get(id);
                if (c) Object.assign(c, fields);
                return c;
            },
        },
        media: {
            findById: async (id) => media.get(id) || null,
            findMediaByIdOrWorkflow: async (id) => {
                const m = media.get(id);
                if (m) return m;
                const rels = workflowMedia.filter((wm) => wm.workflow_id === id);
                if (rels.length > 0) {
                    return media.get(rels[rels.length - 1].media_id) || null;
                }
                return null;
            },
            findByWorkflow: async (wfId) => {
                const rels = workflowMedia.filter((wm) => wm.workflow_id === wfId);
                return rels.map((r) => media.get(r.media_id)).filter(Boolean);
            },
            createMedia: async (fields) => {
                const id = fields.id || randomUUID();
                const record = { id, ...fields };
                media.set(id, record);
                return record;
            },
        },
        characterMedia: {
            findByCharacter: async (charId) => characterMedia.filter((cm) => cm.character_id === charId),
            findByMedia: async (mediaId) => characterMedia.filter((cm) => cm.media_id === mediaId),
            attachMedia: async ({ characterId, mediaId, role = "sheet" }) => {
                const existing = characterMedia.find((cm) => cm.character_id === characterId && cm.media_id === mediaId);
                if (existing) {
                    if (role === "sheet") {
                        existing.role = "sheet";
                        existing.created_at = new Date().toISOString();
                    }
                    return { character_id: characterId, media_id: mediaId, role: existing.role, is_existing: true };
                }
                const link = { character_id: characterId, media_id: mediaId, role, created_at: new Date().toISOString() };
                characterMedia.push(link);
                return { character_id: characterId, media_id: mediaId, role, is_existing: false };
            },
        },
    };

    const assertOwns = async (resourceType, id, userId) => {
        if (resourceType === "character") {
            const c = await db.characters.findByCharacterId(id);
            if (c && c.user_id === userId) return c;
            const err = new Error("Character not found");
            err.statusCode = 404;
            throw err;
        }
        if (resourceType === "media") {
            const m = await db.media.findById(id);
            if (m) {
                if (m.user_id === userId) return m;
                const wfLink = workflowMedia.find((wm) => wm.media_id === m.id);
                const wf = wfLink ? workflows.get(wfLink.workflow_id) : null;
                if (wf && wf.user_id === userId) return m;
            }
            const err = new Error("Media not found");
            err.statusCode = 404;
            throw err;
        }
        const err = new Error("Not found");
        err.statusCode = 404;
        throw err;
    };

    const mediaUploadService = {
        upload: async () => ({ uploaded: [] }),
        discard: async () => ({}),
    };

    const characterMediaService = new CharacterMediaService({
        db,
        storageService: {},
        mediaUploadService,
        assertOwns,
    });

    return {
        workflows,
        media,
        workflowMedia,
        characterMedia,
        characters,
        characterMediaService,
    };
}

describe("Character Sheet from Project Assets Reproduction", () => {
    const USER_ID = "user-123";
    const PROJECT_ID = "proj-123";
    const CHAR_WF_ID = "char-wf-001";
    const CHAR_ID = CHAR_WF_ID;

    it("Scenario A: User selects a media asset from a generation workflow (ImportMediaPopover rewrites id to workflow_id)", async () => {
        const h = setupBugHarness();

        // 1. Existing character
        h.workflows.set(CHAR_WF_ID, {
            id: CHAR_WF_ID,
            user_id: USER_ID,
            project_id: PROJECT_ID,
            workflow_type: "CHARACTER",
            primary_media_id: null,
        });
        h.characters.set(CHAR_ID, {
            id: CHAR_ID,
            workflow_id: CHAR_WF_ID,
            project_id: PROJECT_ID,
            user_id: USER_ID,
        });

        // 2. An asset in the project created by an image-gen workflow
        const GEN_WF_ID = "wf-gen-999";
        const MEDIA_ID = "media-img-888";
        h.workflows.set(GEN_WF_ID, {
            id: GEN_WF_ID,
            user_id: USER_ID,
            project_id: PROJECT_ID,
            workflow_type: "GENERATED",
            primary_media_id: MEDIA_ID,
        });
        h.media.set(MEDIA_ID, {
            id: MEDIA_ID,
            project_id: PROJECT_ID,
            url: "https://storage.example.com/gen.png",
            status: "success",
        });
        h.workflowMedia.push({
            workflow_id: GEN_WF_ID,
            media_id: MEDIA_ID,
            role: "output",
            is_primary: true,
        });

        // What ImportMediaPopover produces when user selects this asset:
        // canonicalWorkflowId = item.workflow_id -> GEN_WF_ID
        // asset.id = GEN_WF_ID
        // useCharacter selects mediaId = GEN_WF_ID (or item.id)
        // And calls CharacterMediaService.uploadSheetMedia({ characterId: CHAR_ID, mediaId: GEN_WF_ID, projectId: PROJECT_ID, userId: USER_ID })
        const res = await h.characterMediaService.uploadSheetMedia({
            characterId: CHAR_ID,
            mediaId: GEN_WF_ID,
            projectId: PROJECT_ID,
            userId: USER_ID,
        });

        assert.equal(res.ok, true);
        assert.equal(res.media.id, MEDIA_ID);
        assert.equal(res.url, "https://storage.example.com/gen.png");
    });

    it("Scenario B: User selects an uploaded project asset (role: original in workflow_media)", async () => {
        const h = setupBugHarness();

        // Existing character
        h.workflows.set(CHAR_WF_ID, {
            id: CHAR_WF_ID,
            user_id: USER_ID,
            project_id: PROJECT_ID,
            workflow_type: "CHARACTER",
            primary_media_id: null,
        });
        h.characters.set(CHAR_ID, {
            id: CHAR_ID,
            workflow_id: CHAR_WF_ID,
            project_id: PROJECT_ID,
            user_id: USER_ID,
        });

        // Uploaded project media (e.g. uploaded directly to project or imported)
        const UPLOAD_WF_ID = "wf-upload-777";
        const UPLOAD_MEDIA_ID = "media-upload-777";
        h.workflows.set(UPLOAD_WF_ID, {
            id: UPLOAD_WF_ID,
            user_id: USER_ID,
            project_id: PROJECT_ID,
            workflow_type: "UPLOAD",
            primary_media_id: UPLOAD_MEDIA_ID,
        });
        h.media.set(UPLOAD_MEDIA_ID, {
            id: UPLOAD_MEDIA_ID,
            project_id: PROJECT_ID,
            user_id: USER_ID,
            url: "https://storage.example.com/standalone.png",
            status: "success",
        });
        h.workflowMedia.push({
            workflow_id: UPLOAD_WF_ID,
            media_id: UPLOAD_MEDIA_ID,
            role: "original",
            is_primary: true,
        });

        const res = await h.characterMediaService.uploadSheetMedia({
            characterId: CHAR_ID,
            mediaId: UPLOAD_MEDIA_ID,
            projectId: PROJECT_ID,
            userId: USER_ID,
        });

        assert.equal(res.ok, true);
        assert.equal(res.media.id, UPLOAD_MEDIA_ID);
    });

    it("Scenario C: Legacy character entity in characters table with separate or null workflow_id", async () => {
        const h = setupBugHarness();

        const LEGACY_CHAR_ID = "char-legacy-entity-001";
        const LEGACY_WF_ID = "wf-container-002";

        // Character workflow exists under LEGACY_WF_ID
        h.workflows.set(LEGACY_WF_ID, {
            id: LEGACY_WF_ID,
            user_id: USER_ID,
            project_id: PROJECT_ID,
            workflow_type: "CHARACTER_SHEET",
            primary_media_id: null,
        });
        // Character row has id = LEGACY_CHAR_ID and workflow_id = LEGACY_WF_ID
        h.characters.set(LEGACY_CHAR_ID, {
            id: LEGACY_CHAR_ID,
            workflow_id: LEGACY_WF_ID,
            project_id: PROJECT_ID,
            user_id: USER_ID,
        });

        const MEDIA_ID = "media-img-555";
        const SOURCE_WF_ID = "wf-source-555";
        h.workflows.set(SOURCE_WF_ID, {
            id: SOURCE_WF_ID,
            user_id: USER_ID,
            project_id: PROJECT_ID,
            workflow_type: "UPLOAD",
            primary_media_id: MEDIA_ID,
        });
        h.media.set(MEDIA_ID, {
            id: MEDIA_ID,
            project_id: PROJECT_ID,
            user_id: USER_ID,
            url: "https://storage.example.com/legacy.png",
            status: "success",
        });
        h.workflowMedia.push({
            workflow_id: SOURCE_WF_ID,
            media_id: MEDIA_ID,
            role: "original",
            is_primary: true,
        });

        // uploadSheetMedia is invoked with characterId = LEGACY_CHAR_ID
        const res = await h.characterMediaService.uploadSheetMedia({
            characterId: LEGACY_CHAR_ID,
            mediaId: MEDIA_ID,
            projectId: PROJECT_ID,
            userId: USER_ID,
        });

        assert.equal(res.ok, true);
        assert.equal(res.media.id, MEDIA_ID);
    });
});

describe("T2 Standalone CharacterService — Zero Workflow Coupling & 3-Table Safe Delete", () => {
    it("creates, updates, and directly deletes a standalone character without touching public.workflow, cleaning storage ONLY for true orphans", async () => {
        const characters = new Map();
        const characterMediaLinks = [
            { character_id: "char-del-1", media_id: "m-orphan", role: "sheet" },
            { character_id: "char-del-1", media_id: "m-shared", role: "detail" },
        ];
        const deletedStorageUrls = [];
        const unlinkedCalls = [];

        characters.set("char-del-1", {
            id: "char-del-1",
            user_id: "user-1",
            project_id: "proj-1",
            workflow_id: null,
            name: "Nova",
            is_favorited: false,
        });

        const mockDb = {
            characters: {
                upsert: async (row) => {
                    characters.set(row.id, { ...row });
                    return row;
                },
                findByCharacterId: async (id) => characters.get(id) || null,
                updateCharacterFields: async (id, patch) => {
                    const row = characters.get(id);
                    if (!row) return null;
                    Object.assign(row, patch);
                    return row;
                },
                deleteById: async (id) => {
                    characters.delete(id);
                },
            },
            characterMedia: {
                findByCharacter: async (cid) => characterMediaLinks.filter((l) => l.character_id === cid),
                unlinkAndReapOrphan: async (cid, mid, role) => {
                    unlinkedCalls.push({ cid, mid, role });
                    if (mid === "m-orphan") {
                        return { unlinked: true, is_orphan: true, storage_url: "https://storage.test/orphan.png", remaining_links: 0 };
                    }
                    return { unlinked: true, is_orphan: false, storage_url: null, remaining_links: 1 };
                },
            },
        };

        const storageService = {
            deleteByUrl: async (url) => { deletedStorageUrls.push(url); },
        };

        const service = new CharacterService({
            db: mockDb,
            storageService,
            mediaService: { storageService, uploadSheetMedia: async () => ({ media: { id: "m-new", role: "sheet" } }) },
            generationService: {
                enqueueSheetGeneration: async () => ({
                    ok: true,
                    taskId: "task-gen-1",
                    status: "processing",
                    needsCredits: false,
                    message: "Character sheet generation initiated.",
                    placeholderMedia: { id: "m-placeholder-1", status: "processing" },
                }),
            },
            assertOwns: async () => ({ id: "char-del-1" }),
            assertOwnsAny: async () => ({ id: "ref-1" }),
        });

        // Create character via upload emits truthful sheet_media_id (ZERO primary_media_id)
        const createdUpload = await service.createCharacter({
            projectId: "proj-1",
            userId: "user-1",
            name: "Upload Hero",
            imageUrl: "https://cdn.test/hero.png",
        });
        assert.equal(createdUpload.character.sheet_media_id, "m-new");
        assert.equal("primary_media_id" in createdUpload.character, false, "createCharacter upload path must NOT emit primary_media_id");

        // Create character via AI generation emits truthful sheet_media_id (ZERO primary_media_id)
        const createdGen = await service.createCharacter({
            projectId: "proj-1",
            userId: "user-1",
            name: "Gen Hero",
            prompt: "Cyberpunk knight",
        });
        assert.equal(createdGen.character.sheet_media_id, "m-placeholder-1");
        assert.equal("primary_media_id" in createdGen.character, false, "createCharacter generation path must NOT emit primary_media_id");

        // Update standalone character (favoriting & renaming)
        const updated = await service.updateCharacter({
            characterId: "char-del-1",
            updates: { name: "Nova Prime", is_favorited: true },
            userId: "user-1",
        });
        assert.equal(updated.character.name, "Nova Prime");
        assert.equal(updated.character.is_favorited, true);

        // Delete standalone character
        const delRes = await service.deleteCharacter({ characterId: "char-del-1", userId: "user-1" });
        assert.equal(delRes.characterId, "char-del-1");
        assert.equal(delRes.unlinkedMediaCount, 2);
        assert.equal(delRes.deletedOrphanCount, 1);
        assert.deepEqual(deletedStorageUrls, ["https://storage.test/orphan.png"], "Only orphan media storage URL must be deleted; shared media must be preserved");
        assert.equal(characters.has("char-del-1"), false, "Character row must be deleted");
        assert.equal(unlinkedCalls.length, 2);
    });

    it("Stage 1 slimmed schema: CharacterRepository packs profile JSONB, hydrates DTO aliases, and never queries dropped workflow_id", async () => {
        const { CharacterRepository } = await import("#media/tools");
        const repo = new CharacterRepository();
        const queries = [];
        let storedRow = null;

        const fakeClient = {
            from: (table) => {
                const record = { table, ops: [] };
                queries.push(record);
                const chain = {
                    select: (cols) => { record.ops.push(["select", cols]); return chain; },
                    eq: (col, val) => { record.ops.push(["eq", col, val]); return chain; },
                    or: (expr) => { record.ops.push(["or", expr]); return chain; },
                    upsert: (payload) => {
                        record.ops.push(["upsert", payload]);
                        storedRow = { ...payload };
                        return chain;
                    },
                    update: (patch) => {
                        record.ops.push(["update", patch]);
                        storedRow = { ...(storedRow || {}), ...patch };
                        return chain;
                    },
                    maybeSingle: async () => ({ data: storedRow ? { ...storedRow } : null, error: null }),
                };
                return chain;
            },
        };
        repo.client = () => fakeClient;

        const created = await repo.upsert({
            id: "char-slim-1",
            user_id: "user-1",
            project_id: "proj-1",
            title: "Lyra",
            character_info: "Silver-haired mage",
            workflow_id: "dropped-wf",
            primary_media_id: "dropped-media",
            status: "completed",
            archetype: "sorceress",
            traits: { hair: "silver" },
        });

        // Verify raw DB payload has ONLY slimmed columns
        assert.equal(storedRow.name, "Lyra");
        assert.equal(storedRow.description, "Silver-haired mage");
        assert.equal(storedRow.title, undefined);
        assert.equal(storedRow.character_info, undefined);
        assert.equal(storedRow.workflow_id, undefined);
        assert.equal(storedRow.primary_media_id, undefined);
        assert.equal(storedRow.status, undefined);
        assert.deepEqual(storedRow.profile, { archetype: "sorceress", traits: { hair: "silver" } });

        // Verify hydrated DTO preserves compatibility aliases
        assert.equal(created.title, "Lyra");
        assert.equal(created.character_info, "Silver-haired mage");
        assert.equal(created.archetype, "sorceress");
        assert.deepEqual(created.traits, { hair: "silver" });

        // Verify findByCharacterId uses eq("id") and NEVER touches workflow_id
        const found = await repo.findByCharacterId("char-slim-1");
        assert.equal(found.id, "char-slim-1");
        assert.equal(found.archetype, "sorceress");
        const orOps = queries.flatMap((q) => q.ops).filter((op) => op[0] === "or");
        assert.equal(orOps.length, 0, "Must never generate .or(...workflow_id...) queries");
    });
});
}
