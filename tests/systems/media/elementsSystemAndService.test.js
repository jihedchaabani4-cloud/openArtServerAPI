import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as mediaToolsNamespace from "#media/tools";
import * as mediaApiNamespace from "#media/api";
import {
    configureElements,
    getElementPromptContext,
    validateElementsExist,
    formatElementMediaItem,
    resolveElementCoverMedia,
    ElementRepository,
    ElementMediaRepository,
    ElementService,
    ElementMediaService,
    ElementAnalysisService,
    ElementsError,
    ElementsValidationError,
    ElementsNotFoundError,
    ElementsConflictError,
    ElementsUnauthorizedError,
} from "#media/tools";
import { elementRoutes } from "#media/api";
import { elementRepository } from "../../../src/systems/media/internal/elements/db/ElementRepository.js";
import promptBuilderProService, {
    extractElementTokens,
    stripElementTokens,
    PromptBuilderProService,
} from "../../../src/systems/media/internal/elements/services/promptBuilderProService.js";
import { getElementContextForPrompt } from "../../../src/systems/media/internal/elements/services/ElementService.js";
import {
    createElement,
    listProjectElements,
    addImageToElement,
    removeImageFromElement,
    updateElement,
    toggleElementLike,
    setElementCover,
    deleteElement,
} from "../../../src/systems/media/internal/elements/controllers/elementController.js";

// ─── Source: elementsSystem.test.js ───
{
describe("Media Elements Module (#media/tools & #media/api)", () => {
    describe("1. Exported Error Hierarchy", () => {
        it("ElementsError inherits from AppError with 500 status", () => {
            const err = new ElementsError("ELEM_ERR", "Elements system failure");
            assert.equal(err.statusCode, 500);
            assert.equal(err.code, "ELEM_ERR");
        });

        it("ElementsValidationError sets 400 status and field context", () => {
            const err = new ElementsValidationError("Invalid elementId", { field: "elementId" });
            assert.equal(err.statusCode, 400);
            assert.equal(err.field, "elementId");
        });

        it("ElementsNotFoundError sets 404 status and elementId context", () => {
            const err = new ElementsNotFoundError("Element not found", { elementId: "elem-123" });
            assert.equal(err.statusCode, 404);
            assert.equal(err.elementId, "elem-123");
        });

        it("ElementsConflictError sets 409 status", () => {
            const err = new ElementsConflictError("Element quota exceeded");
            assert.equal(err.statusCode, 409);
        });

        it("ElementsUnauthorizedError sets 403 status", () => {
            const err = new ElementsUnauthorizedError("Access denied", { elementId: "elem-123", userId: "user-456" });
            assert.equal(err.statusCode, 403);
        });
    });

    describe("2. Tools Interface (#media/tools)", () => {
        it("getElementPromptContext returns empty context when elementIds is empty", async () => {
            const res = await getElementPromptContext({ elementIds: [] });
            assert.deepEqual(res, {
                elements: [],
                referenceMediaUrls: [],
            });
        });

        it("getElementPromptContext throws ElementsNotFoundError when an element is missing", async () => {
            const origResolve = elementRepository.resolveRecord;
            elementRepository.resolveRecord = async () => null;

            try {
                await assert.rejects(
                    async () => getElementPromptContext({ elementIds: ["missing-elem-uuid"] }),
                    (err) => err instanceof ElementsNotFoundError && err.statusCode === 404
                );
            } finally {
                elementRepository.resolveRecord = origResolve;
            }
        });

        it("getElementPromptContext returns aggregated traits and reference URLs from element_media", async () => {
            const mockRecord1 = {
                id: "elem-1",
                workflow_id: null,
                name: "Cyber Katana",
                description: "A neon blade emitting high-frequency plasma.",
                guidelines: "Keep blade blue and hilt carbon fiber.",
            };

            const origResolve = elementRepository.resolveRecord;
            elementRepository.resolveRecord = async (id) => (id === "elem-1" ? mockRecord1 : null);

            const mockElementMediaRepo = {
                findByElement: async (elemId) => {
                    assert.equal(elemId, "elem-1");
                    return [
                        { id: "m-blade-1", url: "https://cdn.art/blade1.png", status: "success", is_cover: true },
                        { id: "m-blade-2", url: "https://cdn.art/blade2.png", status: "success", is_cover: false },
                    ];
                },
            };

            try {
                const res = await getElementPromptContext({
                    elementIds: ["elem-1"],
                    elementMediaRepository: mockElementMediaRepo,
                });
                assert.equal(res.elements.length, 1);
                assert.equal(res.elements[0].name, "Cyber Katana");
                assert.equal(res.elements[0].guidelines, "Keep blade blue and hilt carbon fiber.");
                assert.deepEqual(res.referenceMediaUrls, [
                    "https://cdn.art/blade1.png",
                    "https://cdn.art/blade2.png",
                ]);
            } finally {
                elementRepository.resolveRecord = origResolve;
            }
        });

        it("getElementPromptContext resolves real visual URLs from element_media prioritizing explicit is_cover and filtering non-success rows", async () => {
            const mockRecord = {
                id: "elem-em-1",
                workflow_id: null,
                name: "Obsidian Crown",
                description: "Volcanic glass crown with gold filigree",
                guidelines: "Preserve jagged silhouette and warm gold veins",
            };

            const mockElementMediaRepo = {
                findByElement: async (elemId) => {
                    assert.equal(elemId, "elem-em-1");
                    return [
                        { id: "m-failed", url: "https://cdn.art/crown-failed.png", status: "failed", is_cover: false },
                        { id: "m-saved", url: null, status: "saved", is_cover: false },
                        { id: "m-ref", url: "https://cdn.art/crown-ref.png", status: "success", is_cover: false },
                        { id: "m-detail", url: "https://cdn.art/crown-detail.png", status: "success", is_cover: false },
                        { id: "m-cover", url: "https://cdn.art/crown-cover.png", status: "success", is_cover: true },
                        { id: "m-cover-dup", url: "https://cdn.art/crown-cover.png", status: "success", is_cover: false },
                    ];
                },
            };

            const origResolve = elementRepository.resolveRecord;
            elementRepository.resolveRecord = async (id) => (id === "elem-em-1" ? mockRecord : null);

            try {
                const res = await getElementPromptContext({
                    elementIds: ["elem-em-1"],
                    elementMediaRepository: mockElementMediaRepo,
                });
                assert.equal(res.elements.length, 1);
                assert.equal(res.elements[0].id, "elem-em-1");
                assert.equal(res.elements[0].workflowId, null);
                assert.deepEqual(res.elements[0].referenceMediaUrls, [
                    "https://cdn.art/crown-cover.png",
                    "https://cdn.art/crown-ref.png",
                    "https://cdn.art/crown-detail.png",
                ]);
                assert.deepEqual(res.referenceMediaUrls, [
                    "https://cdn.art/crown-cover.png",
                    "https://cdn.art/crown-ref.png",
                    "https://cdn.art/crown-detail.png",
                ]);
            } finally {
                elementRepository.resolveRecord = origResolve;
            }
        });

        it("formatElementMediaItem & resolveElementCoverMedia emit pure is_cover/isCover DTOs with zero role or is_primary", () => {
            const itemA = formatElementMediaItem({
                row: { media_id: "m-1", element_id: "elem-1", is_cover: false, created_at: "2026-12-09T00:00:00Z" },
                mediaRecord: { id: "m-1", url: "https://cdn.art/1.png", status: "success", width: 512, height: 512 },
                elementId: "elem-1",
                projectId: "proj-1",
            });
            const itemB = formatElementMediaItem({
                row: { media_id: "m-2", element_id: "elem-1", is_cover: true, created_at: "2026-12-09T00:01:00Z" },
                mediaRecord: { id: "m-2", url: "https://cdn.art/2.png", status: "success", width: 1024, height: 1024 },
                elementId: "elem-1",
                projectId: "proj-1",
            });

            assert.equal(itemA.is_cover, false);
            assert.equal(itemA.isCover, false);
            assert.equal("role" in itemA, false);
            assert.equal("mediaRole" in itemA, false);
            assert.equal("is_primary" in itemA, false);
            assert.equal("isPrimary" in itemA, false);

            assert.equal(itemB.is_cover, true);
            assert.equal(itemB.isCover, true);

            const cover = resolveElementCoverMedia([itemA, itemB]);
            assert.equal(cover.coverMediaId, "m-2");
            assert.equal(cover.coverMediaUrl, "https://cdn.art/2.png");
            assert.equal(cover.coverMedia, itemB);

            const noCover = resolveElementCoverMedia([itemA]);
            assert.deepEqual(noCover, { coverMedia: null, coverMediaId: null, coverMediaUrl: null });
        });

        it("validateElementsExist throws ElementsValidationError if elementIds is empty", async () => {
            await assert.rejects(
                async () => validateElementsExist({ elementIds: [] }),
                (err) => err instanceof ElementsValidationError && err.statusCode === 400
            );
        });

        it("validateElementsExist returns true when all elements exist", async () => {
            const origResolve = elementRepository.resolveRecord;
            elementRepository.resolveRecord = async (id) => ({ id });

            try {
                const valid = await validateElementsExist({ elementIds: ["elem-1", "elem-2"] });
                assert.equal(valid, true);
            } finally {
                elementRepository.resolveRecord = origResolve;
            }
        });

        it("exposes elementRoutes on #media/api and 15 canonical element exports on #media/tools with zero controller, singleton, prompt-builder, or default leaks", () => {
            assert.equal(typeof mediaApiNamespace.elementRoutes, "function");
            assert.equal(mediaApiNamespace.elementRoutes, elementRoutes);

            const expectedElementToolsExports = [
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
                "configureElements",
                "formatElementMediaItem",
                "getElementPromptContext",
                "resolveElementCoverMedia",
                "validateElementsExist",
            ].sort();

            for (const name of expectedElementToolsExports) {
                assert.notEqual(mediaToolsNamespace[name], undefined, `#media/tools must export ${name}`);
            }

            for (const forbiddenApi of [
                "createElement",
                "listProjectElements",
                "getElementById",
                "deleteElement",
                "addImageToElement",
                "removeImageFromElement",
                "updateElement",
                "toggleElementLike",
                "setElementCover",
                "setElementPrimaryMedia",
                "analyzeElement",
                "buildPrompt",
                "createPreUploadElementCapacityGuard",
                "preUploadElementCapacityGuard",
                "default",
            ]) {
                assert.equal(mediaApiNamespace[forbiddenApi], undefined, `#media/api must not export ${forbiddenApi}`);
            }

            for (const forbiddenTool of [
                "elementRepository",
                "elementMediaRepository",
                "extractElementTokens",
                "stripElementTokens",
                "PromptBuilderProService",
                "promptBuilderProService",
                "getElementContextForPrompt",
                "extractValidHttpUrls",
                "default",
            ]) {
                assert.equal(mediaToolsNamespace[forbiddenTool], undefined, `#media/tools must not export ${forbiddenTool}`);
            }
        });

        it("exports sealed element services/classes on #media/tools and keeps internal helpers accessible internally", () => {
            assert.equal(typeof configureElements, "function");
            assert.ok(ElementService);
            assert.ok(ElementMediaService);
            assert.ok(ElementAnalysisService);
            assert.ok(ElementRepository);
            assert.ok(elementRepository);
            assert.equal(typeof extractElementTokens, "function");
            assert.equal(typeof stripElementTokens, "function");
            assert.ok(PromptBuilderProService);
            assert.equal(typeof getElementContextForPrompt, "function");
        });

        it("internal services throw typed Elements*Error subclasses instead of raw Error", async () => {
            await assert.rejects(
                () => promptBuilderProService.buildMultiElementPayload({ userPrompt: "" }),
                (err) => err instanceof ElementsValidationError && err.statusCode === 400 && err.message.includes("ERR_INVALID_PARAMS: userPrompt is required")
            );

            const analysis = new ElementAnalysisService();
            await assert.rejects(
                () => analysis.analyzeElement({ imageUrls: [] }),
                (err) => err instanceof ElementsValidationError && err.statusCode === 400 && err.message.includes("No reference images found")
            );

            assert.throws(
                () => new ElementService({ db: {}, mediaService: null }),
                (err) => err instanceof ElementsError && err.statusCode === 500 && err.message.includes("ElementService requires mediaService")
            );
        });
    });

    describe("3. HTTP API Gateway (#media/api)", () => {
        it("exports an Express router with all element endpoints", () => {
            assert.ok(elementRoutes);
            assert.ok(Array.isArray(elementRoutes.stack));

            const routes = elementRoutes.stack
                .filter((layer) => layer.route)
                .map((layer) => ({
                    path: layer.route.path,
                    methods: Object.keys(layer.route.methods),
                }));

            const paths = routes.map((r) => r.path);
            assert.ok(paths.includes("/"));
            assert.ok(paths.includes("/analyze"));
            assert.ok(paths.includes("/project/:projectId"));
            assert.ok(paths.includes("/build-prompt"));
            assert.ok(paths.includes("/:id/images"));
            assert.ok(paths.includes("/:id/images/:mediaId"));
            assert.ok(paths.includes("/:id/like"));
            assert.ok(paths.includes("/:id/cover"));
            assert.equal(paths.includes("/:id/primary-media"), false, "Legacy /:id/primary-media route must be removed");
            assert.ok(paths.includes("/:id"));
            assert.ok(routes.some((r) => r.path === "/:id/like" && r.methods.includes("patch")));
            assert.ok(routes.some((r) => r.path === "/:id/cover" && r.methods.includes("patch")));
        });
    });
});
}

// ─── Source: elementPartialUpdateContract.test.js ───
{
describe("Element PATCH /api/v2/elements/:id Partial Update Contract (standalone element_media)", () => {
    function createMockDb() {
        const elements = [];
        const media = [];
        const elementMedia = [];

        return {
            elements: {
                create: async (payload) => {
                    const row = { id: `00000000-0000-0000-0000-00000000000${elements.length + 1}`, ...payload };
                    elements.push(row);
                    return row;
                },
                resolveRecord: async (id) => {
                    return elements.find((e) => e.id === id || e.workflow_id === id) || null;
                },
                findById: async (id) => elements.find((e) => e.id === id) || null,
                findByProject: async (projectId) => elements.filter((e) => e.project_id === projectId),
                update: async (id, patch) => {
                    const el = elements.find((e) => e.id === id || e.workflow_id === id);
                    if (!el) return null;
                    Object.assign(el, patch);
                    return el;
                },
            },
            media: {
                createMedia: async (payload) => {
                    const row = { id: `media-${media.length + 1}`, status: "success", ...payload };
                    media.push(row);
                    return row;
                },
                findById: async (id) => media.find((m) => m.id === id) || null,
                deleteById: async (id) => {
                    const idx = media.findIndex((m) => m.id === id);
                    if (idx !== -1) media.splice(idx, 1);
                },
            },
            elementMedia: {
                attachMedia: async ({ elementId, mediaId, autoCover = true }) => {
                    const hasCover = elementMedia.some((em) => em.element_id === elementId && em.is_cover === true);
                    const isCover = Boolean(autoCover && !hasCover);
                    const row = { element_id: elementId, media_id: mediaId, is_cover: isCover, is_existing: false };
                    elementMedia.push(row);
                    return row;
                },
                getCoverMedia: async (elementId) => {
                    const link = elementMedia.find((em) => em.element_id === elementId && em.is_cover === true);
                    if (!link) return null;
                    const m = media.find((med) => med.id === link.media_id);
                    return { ...link, url: m?.url || null };
                },
                findByElement: async (elementId) => {
                    return elementMedia
                        .filter((em) => em.element_id === elementId)
                        .map((link) => {
                            const m = media.find((med) => med.id === link.media_id);
                            return { ...(m || {}), ...link };
                        });
                },
                findByElementIds: async (elementIds) => {
                    return elementMedia
                        .filter((em) => elementIds.includes(em.element_id))
                        .map((link) => {
                            const m = media.find((med) => med.id === link.media_id);
                            return { ...(m || {}), ...link };
                        });
                },
                setCoverMedia: async (elementId, mediaId) => {
                    for (const em of elementMedia) {
                        if (em.element_id === elementId) {
                            em.is_cover = (em.media_id === mediaId);
                        }
                    }
                    return { element_id: elementId, media_id: mediaId, is_cover: true };
                },
                clearCoverMedia: async (elementId) => {
                    for (const em of elementMedia) {
                        if (em.element_id === elementId) {
                            em.is_cover = false;
                        }
                    }
                    return { element_id: elementId, cleared: true };
                },
            },
            _store: { elements, media, elementMedia },
        };
    }

    function createTestMediaService(mockDb) {
        return new ElementMediaService({
            db: mockDb,
            storageService: {
                deleteByUrl: async () => {},
            },
            mediaUploadService: {
                upload: async ({ files }) => {
                    const uploaded = (files || []).map((f, i) => {
                        const url = typeof f === "string" ? f : f?.url || "https://example.com/cover.png";
                        return {
                            storageKey: `key-${Date.now()}-${i}`,
                            url,
                            mimeType: "image/png",
                            size: 1024,
                            type: "image",
                            width: 512,
                            height: 512,
                            ratio: "1:1",
                            format: "png",
                            durationSec: null,
                            originalName: "test.png",
                        };
                    });
                    return { uploaded, files: uploaded };
                },
                discard: async () => ({}),
            },
            assertOwns: async () => true,
        });
    }

    const allowAllOwnership = async () => true;

    it("1. Single-field update (name only): changes name directly on public.element, preserves omitted description and Cover (zero workflow)", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: allowAllOwnership });

        const { element } = await elementService.createElement({
            name: "Initial Name",
            description: "Keep this untouched",
            projectId: "proj-1",
            userId: "user-1",
        });

        assert.equal(element.workflow_id, undefined, "Dropped workflow_id column must not be sent");

        await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/cover.png",
            userId: "user-1",
        });

        const updated = await elementService.updateElement(element.id, { name: "Updated Name" }, "user-1");

        assert.equal(updated.name, "Updated Name");
        assert.equal(updated.description, "Keep this untouched", "Omitted description must not be overwritten or set to null");
        assert.equal(updated.cover_media_url, "https://example.com/cover.png", "Omitted coverMediaId must preserve existing Cover");
        assert.equal(updated.coverMediaUrl, "https://example.com/cover.png");
        assert.equal("primary_media_id" in updated, false);
        assert.equal("primary_media_url" in updated, false);
    });

    it("2. Single-field update (description only): changes description, preserves omitted name and Cover", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: allowAllOwnership });

        const { element } = await elementService.createElement({
            name: "Steady Name",
            description: "Old description",
            projectId: "proj-1",
            userId: "user-1",
        });

        await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/cover.png",
            userId: "user-1",
        });

        const updated = await elementService.updateElement(element.id, { description: "Brand new description" }, "user-1");

        assert.equal(updated.name, "Steady Name", "Omitted name must remain unchanged");
        assert.equal(updated.description, "Brand new description");
        assert.equal(updated.cover_media_url, "https://example.com/cover.png", "Cover must remain unchanged");
    });

    it("3. Multi-field update: updates name, description, and guidelines together; preserves omitted coverMediaId", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: allowAllOwnership });

        const { element } = await elementService.createElement({
            name: "Original Name",
            description: "Original Description",
            projectId: "proj-1",
            userId: "user-1",
        });

        await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/cover.png",
            userId: "user-1",
        });

        const updated = await elementService.updateElement(element.id, {
            name: "Multi-Updated Name",
            description: "Multi-Updated Description",
            guidelines: "Strict guidelines",
        }, "user-1");

        assert.equal(updated.name, "Multi-Updated Name");
        assert.equal(updated.description, "Multi-Updated Description");
        assert.equal(updated.guidelines, "Strict guidelines");
        assert.equal(updated.cover_media_url, "https://example.com/cover.png", "Cover preserved");
    });

    it("4. Atomic Cover change via coverMediaId: switches cover media when mediaId belongs to element_media", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: allowAllOwnership });

        const { element } = await elementService.createElement({
            name: "Vehicle",
            description: "Cyberpunk Bike",
            projectId: "proj-1",
            userId: "user-1",
        });

        await mediaService.addReferenceMedia({ elementId: element.id, imageUrl: "https://example.com/front.png", userId: "user-1" });
        await mediaService.addReferenceMedia({ elementId: element.id, imageUrl: "https://example.com/side.png", userId: "user-1" });

        const sideMediaId = mockDb._store.media[1].id;

        const updated = await elementService.updateElement(element.id, {
            coverMediaId: sideMediaId,
        }, "user-1");

        assert.equal(updated.name, "Vehicle", "Name untouched");
        assert.equal(updated.description, "Cyberpunk Bike", "Description untouched");
        assert.equal(updated.cover_media_url, "https://example.com/side.png", "Cover media URL updated to side image");
        assert.equal(updated.cover_media_id, sideMediaId);
        assert.equal(updated.coverMediaId, sideMediaId);

        const coverLinks = mockDb._store.elementMedia.filter((em) => em.is_cover === true);
        assert.equal(coverLinks.length, 1, "Exactly one cover link");
        assert.equal(coverLinks[0].media_id, sideMediaId);
    });

    it("5. coverMediaId validation: rejects mediaId that does NOT belong to the Element with 400", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: allowAllOwnership });

        const { element } = await elementService.createElement({
            name: "Artifact",
            projectId: "proj-1",
            userId: "user-1",
        });

        await assert.rejects(
            async () => {
                await elementService.updateElement(element.id, { coverMediaId: "unrelated-foreign-media-99" }, "user-1");
            },
            (err) => {
                assert.equal(err.statusCode, 400);
                assert.match(err.message, /does not belong to element/);
                return true;
            }
        );
    });

    it("6. Explicit coverMediaId: null clears the Cover relation; returns cover_media_url: null", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: allowAllOwnership });

        const { element } = await elementService.createElement({
            name: "Relic",
            projectId: "proj-1",
            userId: "user-1",
        });

        await mediaService.addReferenceMedia({ elementId: element.id, imageUrl: "https://example.com/relic.png", userId: "user-1" });

        const updated = await elementService.updateElement(element.id, {
            coverMediaId: null,
        }, "user-1");

        assert.equal(updated.cover_media_url, null, "cover_media_url must be null when coverMediaId is null");
        assert.equal(updated.cover_media_id, null);

        const coverLinks = mockDb._store.elementMedia.filter((em) => em.is_cover === true);
        assert.equal(coverLinks.length, 0, "No media should have is_cover = true after explicit clear");
    });

    it("7. Never confuse omitted coverMediaId (undefined) with explicit coverMediaId: null", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: allowAllOwnership });

        const { element } = await elementService.createElement({
            name: "Gauntlet",
            description: "Armored glove",
            projectId: "proj-1",
            userId: "user-1",
        });

        await mediaService.addReferenceMedia({ elementId: element.id, imageUrl: "https://example.com/gauntlet.png", userId: "user-1" });

        const resA = await elementService.updateElement(element.id, { description: "Updated glove" }, "user-1");
        assert.equal(resA.cover_media_url, "https://example.com/gauntlet.png", "Omitted coverMediaId MUST preserve the cover");

        const resB = await elementService.updateElement(element.id, { coverMediaId: null }, "user-1");
        assert.equal(resB.cover_media_url, null, "Explicit coverMediaId: null MUST clear the cover");

        const resC = await elementService.updateElement(element.id, { name: "Gauntlet V2" }, "user-1");
        assert.equal(resC.cover_media_url, null, "Omitted coverMediaId preserves previous state (null)");
        assert.equal(resC.name, "Gauntlet V2");
    });

    it("8. Controller PATCH /api/v2/elements/:id maps req.body with coverMediaId and returns 200 with updated element", async () => {
        const { elementService } = await import("../../../src/container.js");
        const originalUpdate = elementService.updateElement;

        elementService.updateElement = async (id, patch) => {
            return {
                id,
                name: patch.name || "Original",
                coverMediaId: patch.coverMediaId,
                cover_media_url: patch.coverMediaId ? `https://example.com/${patch.coverMediaId}.png` : null,
            };
        };

        try {
            const req = {
                params: { id: "00000000-0000-0000-0000-000000000001" },
                body: { name: "Patched Element", coverMediaId: "media-99" },
                user: { id: "user-1" },
            };
            let resBody = null;
            const res = {
                status() { return this; },
                json(d) { resBody = d; return this; },
            };

            await updateElement(req, res);
            assert.equal(resBody.status, "success");
            assert.equal(resBody.element.name, "Patched Element");
            assert.equal(resBody.element.cover_media_url, "https://example.com/media-99.png");
        } finally {
            elementService.updateElement = originalUpdate;
        }
    });
});
}

// ─── Source: elementPromptPayloadTokens.test.js ───
{
describe("Ticket 0.2 Unit Test: promptBuilderProService purity and ElementService token resolution", () => {
  it("exports token extraction and stripping helpers", async () => {
    assert.equal(typeof extractElementTokens, "function");
    assert.equal(typeof stripElementTokens, "function");

    const prompt = 'A futuristic scene with @CyberSuit and @"Neon Helmet" in a rainy city';
    const tokens = extractElementTokens(prompt);
    assert.deepEqual(tokens, ["CyberSuit", "Neon Helmet"]);

    const stripped = stripElementTokens(prompt);
    assert.equal(stripped, "A futuristic scene with and in a rainy city");
  });

  it("buildMultiElementPayload builds prompt payload correctly with plain element DTOs", async () => {
    const promptBuilder = promptBuilderProService;

    const payload = await promptBuilder.buildMultiElementPayload({
      userPrompt: "A hero standing on a rooftop @HeroCape",
      elements: [
        {
          name: "HeroCape",
          description: "A dark red flowing cape",
          reference_images: ["https://cdn.example.com/cape.png"],
          _contextNote: "Element Context (HeroCape): A dark red flowing cape",
        },
      ],
    });

    assert.ok(payload);
    assert.ok(payload.compiled_prompt.includes("HeroCape"));
    assert.ok(payload.compiled_prompt.includes("A dark red flowing cape"));
    assert.deepEqual(payload.reference_sheets, ["https://cdn.example.com/cape.png"]);
    assert.deepEqual(payload.referenceImages, ["https://cdn.example.com/cape.png"]);
    assert.equal(payload.contextNote, "Element Context (HeroCape): A dark red flowing cape");
    assert.equal(payload.scenePrompt, "A hero standing on a rooftop");
  });

  it("ElementService.buildPromptPayload resolves @tokens using instance db and getElementContextForPrompt", async () => {
    const { ElementService } = await import("#media/tools");

    const mockElement = {
      id: "elem-123",
      name: "SuperArmor",
      description: "Golden protective plate armor",
      workflow_id: "wf-123",
    };

    const mockMedia = [
      { id: "m-1", url: "https://cdn.example.com/armor-front.jpg" },
      { id: "m-2", url: "https://cdn.example.com/armor-back.jpg" },
    ];

    const fakeDb = {
      elements: {
        findById: async (id) => (id === mockElement.id ? mockElement : null),
        findByName: async (name) => (name.toLowerCase() === mockElement.name.toLowerCase() ? mockElement : null),
        resolveRecord: async () => mockElement,
      },
      elementMedia: {
        findByElement: async (elemId) => (elemId === mockElement.id ? mockMedia : []),
      },
      media: {},
    };

    const service = new ElementService({
      db: fakeDb,
      mediaService: {},
    });

    // Test getElementContextForPrompt directly
    const ctx = await service.getElementContextForPrompt({
      nameOrId: "SuperArmor",
      projectId: "proj-abc",
    });
    assert.ok(ctx);
    assert.equal(ctx.name, "SuperArmor");
    assert.equal(ctx.description, "Golden protective plate armor");
    assert.deepEqual(ctx.referenceImageUrls, [
      "https://cdn.example.com/armor-front.jpg",
      "https://cdn.example.com/armor-back.jpg",
    ]);

    // Test buildPromptPayload which resolves @SuperArmor token
    const result = await service.buildPromptPayload({
      userPrompt: "Warrior wearing @SuperArmor ready for battle",
      projectId: "proj-abc",
    });

    assert.ok(result);
    assert.ok(result.compiled_prompt.includes("SuperArmor"));
    assert.ok(result.compiled_prompt.includes("Golden protective plate armor"));
    assert.deepEqual(result.reference_sheets, [
      "https://cdn.example.com/armor-front.jpg",
      "https://cdn.example.com/armor-back.jpg",
    ]);
    assert.equal(result.scenePrompt, "Warrior wearing ready for battle");
  });
});
}

// ─── Phase 2a: Thin Controller, Single-Pass Ownership & Safe Error Formatting ───
{
describe("Phase 2a: Elements Thin Controller & Single-Pass Service Ownership", () => {
    function createMockRes() {
        const state = { statusCode: 200, body: null };
        const res = {
            status(code) {
                state.statusCode = code;
                return this;
            },
            json(payload) {
                state.body = payload;
                return this;
            },
        };
        return { res, state };
    }

    it("ElementService enforces ownership exactly once across create, list, get, update, and analyze", async () => {
        const ownershipCalls = [];
        const trackedAssertOwns = async (resourceType, id, userId) => {
            ownershipCalls.push({ resourceType, id, userId });
            if (userId === "attacker") {
                const err = new Error(`${resourceType} not found`);
                err.statusCode = 404;
                throw err;
            }
            return { id };
        };

        const mockDb = {
            elements: {
                create: async (p) => ({ id: "00000000-0000-0000-0000-000000000055", ...p }),
                findByProject: async () => [{ id: "00000000-0000-0000-0000-000000000055", name: "Crown", workflow_id: null }],
                resolveRecord: async (id) => ({ id, name: "Crown", workflow_id: null }),
                update: async (id, patch) => ({ id, workflow_id: null, ...patch }),
            },
            media: {},
            elementMedia: {
                findByElementIds: async () => [],
                findByElement: async () => [],
                getCoverMedia: async () => null,
            },
        };

        let analysisCalls = 0;
        const service = new ElementService({
            db: mockDb,
            mediaService: {},
            analysisService: {
                analyzeElement: async () => {
                    analysisCalls++;
                    return { success: true, description: "Analyzed", keywords: [] };
                },
            },
            assertOwns: trackedAssertOwns,
        });

        await service.createElement({ name: "Crown", projectId: "proj-own", userId: "owner-1" });
        await service.listProjectElements("proj-own", { userId: "owner-1" });
        await service.getElementById("00000000-0000-0000-0000-000000000055", { userId: "owner-1" });
        await service.updateElement("00000000-0000-0000-0000-000000000055", { name: "Gold Crown" }, "owner-1");
        await service.analyzeElement({ projectId: "proj-own", elementId: "00000000-0000-0000-0000-000000000055", imageUrls: ["https://cdn.art/1.png"], userId: "owner-1" });

        assert.deepEqual(ownershipCalls, [
            { resourceType: "project", id: "proj-own", userId: "owner-1" },
            { resourceType: "project", id: "proj-own", userId: "owner-1" },
            { resourceType: "element", id: "00000000-0000-0000-0000-000000000055", userId: "owner-1" },
            { resourceType: "element", id: "00000000-0000-0000-0000-000000000055", userId: "owner-1" },
            { resourceType: "project", id: "proj-own", userId: "owner-1" },
            { resourceType: "element", id: "00000000-0000-0000-0000-000000000055", userId: "owner-1" },
        ]);
        assert.equal(analysisCalls, 1);

        // Foreign user rejected fail-closed with 404 before analysis runs
        await assert.rejects(
            () => service.createElement({ name: "Stolen", projectId: "proj-own", userId: "attacker" }),
            (err) => err.statusCode === 404
        );
        await assert.rejects(
            () => service.listProjectElements("proj-own", { userId: "attacker" }),
            (err) => err.statusCode === 404
        );
        await assert.rejects(
            () => service.getElementById("00000000-0000-0000-0000-000000000055", { userId: "attacker" }),
            (err) => err.statusCode === 404
        );
        await assert.rejects(
            () => service.updateElement("00000000-0000-0000-0000-000000000055", { name: "Hacked" }, "attacker"),
            (err) => err.statusCode === 404
        );
        await assert.rejects(
            () => service.analyzeElement({ projectId: "proj-own", workflowId: "wf-own-1", userId: "attacker" }),
            (err) => err.statusCode === 404
        );
        assert.equal(analysisCalls, 1, "analysisService must not run when ownership check fails");

        // Unauthenticated createElement rejected with 401
        await assert.rejects(
            () => service.createElement({ name: "NoAuth", projectId: "proj-own", userId: null }),
            (err) => err.statusCode === 401
        );
    });

    it("Controllers ignore spoofed req.body.userId and mask 5xx errors via safePublicRouteError helper", async () => {
        const { elementService } = await import("../../../src/container.js");

        // 1. createElement ignores req.body.userId when req.user is missing -> 401 fail-closed
        {
            const { res, state } = createMockRes();
            await createElement(
                { user: null, body: { name: "Spoofed", projectId: "proj-1", userId: "victim-user" } },
                res
            );
            assert.equal(state.statusCode, 401);
            assert.equal(state.body.error, true);
            assert.equal(state.body.code, "UNAUTHORIZED");
        }

        // 2. addImageToElement ignores req.body.userId when req.user is missing -> 401 fail-closed
        {
            const { res, state } = createMockRes();
            await addImageToElement(
                {
                    user: null,
                    params: { id: "00000000-0000-0000-0000-000000000055" },
                    body: { imageUrl: "https://example.com/a.png", userId: "victim-user" },
                },
                res
            );
            assert.equal(state.statusCode, 401);
            assert.equal(state.body.error, true);
            assert.equal(state.body.code, "UNAUTHORIZED");
        }

        // 3. 5xx errors in listProjectElements are safely masked (no internal leak)
        const origList = elementService.listProjectElements;
        elementService.listProjectElements = async () => {
            throw new Error("raw postgres connection string secret://db");
        };
        try {
            const { res, state } = createMockRes();
            await listProjectElements({ user: { id: "user-1" }, params: { projectId: "proj-1" } }, res);
            assert.equal(state.statusCode, 500);
            assert.equal(state.body.error, true);
            assert.equal(state.body.code, "INTERNAL_ERROR");
            assert.equal(state.body.category, "SERVER_FAULT");
            assert.equal(state.body.message, "An unexpected error occurred. Please try again later.");
            assert.ok(state.body.traceId);
            assert.doesNotMatch(state.body.message, /secret:\/\/db/);
        } finally {
            elementService.listProjectElements = origList;
        }
    });

    it("addImageToElement & removeImageFromElement verify ownership ONCE (via ElementMediaService) and fail closed on unowned/unauthenticated", async () => {
        const { elementMediaService, db } = await import("../../../src/container.js");

        const origAdd = elementMediaService.addReferenceMedia;
        const origRemove = elementMediaService.removeReferenceMedia;
        const origResolve = db.elements.resolveRecord;
        let resolveCount = 0;
        db.elements.resolveRecord = async () => {
            resolveCount++;
            return null;
        };

        let capturedAddArgs = null;
        let capturedRemoveArgs = null;
        elementMediaService.addReferenceMedia = async (args) => {
            capturedAddArgs = args;
            return { ok: true, media: { id: "m-1", url: "https://cdn.art/1.png" } };
        };
        elementMediaService.removeReferenceMedia = async (args) => {
            capturedRemoveArgs = args;
            return { ok: true, deletedMediaId: args.mediaId };
        };

        try {
            const addRes = createMockRes();
            await addImageToElement(
                {
                    user: { id: "auth-user-1" },
                    params: { id: "00000000-0000-0000-0000-000000000055" },
                    body: { imageUrl: "https://cdn.art/1.png", userId: "spoofed-body-user" },
                },
                addRes.res
            );
            assert.equal(addRes.state.statusCode, 201);
            assert.equal(capturedAddArgs.userId, "auth-user-1", "Must pass req.user.id, never req.body.userId");

            const remRes = createMockRes();
            await removeImageFromElement(
                {
                    user: { id: "auth-user-1" },
                    params: { id: "00000000-0000-0000-0000-000000000055", mediaId: "m-1" },
                },
                remRes.res
            );
            assert.equal(remRes.state.statusCode, 200);
            assert.equal(capturedRemoveArgs.userId, "auth-user-1");
            assert.equal("req" in capturedRemoveArgs, false, "Must not pass Express req into service");
            assert.equal(resolveCount, 0, "Controller must not run duplicate assertOwns before ElementMediaService");
        } finally {
            elementMediaService.addReferenceMedia = origAdd;
            elementMediaService.removeReferenceMedia = origRemove;
            db.elements.resolveRecord = origResolve;
        }
    });
});
}

// ─── T2: Standalone ElementRepository.findByProject, Native Like/Primary Routes & 3-Table Safe Delete ───
{
describe("T2: Decoupled ElementRepository, Native Endpoints & 3-Table Safe Direct Delete", () => {
    function createMockRes() {
        const state = { statusCode: 200, body: null };
        const res = {
            status(code) { state.statusCode = code; return this; },
            json(payload) { state.body = payload; return this; },
        };
        return { res, state };
    }

    it("ElementRepository.findByProject queries element.project_id directly with ZERO .from('workflow') access", async () => {
        const queriedTables = [];
        const eqCalls = [];
        const repo = new ElementRepository();
        repo.client = () => ({
            from: (table) => {
                queriedTables.push(table);
                assert.notEqual(table, "workflow", "ElementRepository.findByProject must NEVER query public.workflow");
                return {
                    select: () => ({
                        eq: (col, val) => {
                            eqCalls.push({ col, val });
                            return {
                                order: async () => ({
                                    data: [
                                        { id: "elem-1", project_id: "proj-t2", user_id: "user-1", name: "Shield", is_favorited: true, primary_media_id: "m-1" },
                                    ],
                                    error: null,
                                }),
                            };
                        },
                    }),
                };
            },
        });

        const rows = await repo.findByProject("proj-t2");
        assert.deepEqual(queriedTables, ["elements"]);
        assert.deepEqual(eqCalls, [{ col: "project_id", val: "proj-t2" }]);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].is_favorited, true);
        assert.equal(rows[0].primary_media_id, "m-1");
    });

    it("ElementRepository.resolveRecord resolves strictly by native UUID id (zero dropped workflow_id queries)", async () => {
        const repo = new ElementRepository();
        const nativeUuid = "11111111-1111-4111-8111-111111111111";
        const otherUuid = "33333333-3333-4333-8333-333333333333";
        const records = [{ id: nativeUuid, name: "Native" }];
        repo.findById = async (id) => records.find((r) => r.id === id) || null;

        const nativeRes = await repo.resolveRecord(nativeUuid);
        assert.equal(nativeRes.id, nativeUuid);

        const missingRes = await repo.resolveRecord(otherUuid);
        assert.equal(missingRes, null);

        const nonUuidRes = await repo.resolveRecord("not-a-uuid");
        assert.equal(nonUuidRes, null);
    });

    it("PATCH /api/v2/elements/:id/like toggles and sets element.is_favorited directly without workflow", async () => {
        const store = { id: "elem-like-1", user_id: "user-1", project_id: "proj-1", is_favorited: false };
        const service = new ElementService({
            db: {
                elements: {
                    resolveRecord: async (id) => (id === store.id ? { ...store } : null),
                    update: async (id, patch) => {
                        Object.assign(store, patch);
                        return { ...store };
                    },
                },
                elementMedia: {},
                media: {},
            },
            mediaService: {},
            assertOwns: async (resourceType, id, userId) => {
                assert.equal(resourceType, "element");
                assert.equal(id, "elem-like-1");
                assert.equal(userId, "user-1");
                return store;
            },
        });

        const toggled = await service.toggleLike({ elementId: "elem-like-1", userId: "user-1" });
        assert.equal(toggled.is_favorited, true);
        assert.equal(store.is_favorited, true);

        const unliked = await service.toggleLike({ elementId: "elem-like-1", favorited: false, userId: "user-1" });
        assert.equal(unliked.is_favorited, false);
        assert.equal(store.is_favorited, false);

        // Controller delegation check
        const { elementService } = await import("../../../src/container.js");
        const origToggle = elementService.toggleLike;
        elementService.toggleLike = async (args) => service.toggleLike(args);
        try {
            const { res, state } = createMockRes();
            await toggleElementLike(
                { params: { id: "elem-like-1" }, body: { is_favorited: true }, user: { id: "user-1" } },
                res
            );
            assert.equal(state.statusCode, 200);
            assert.equal(state.body.ok, true);
            assert.equal(state.body.is_favorited, true);
        } finally {
            elementService.toggleLike = origToggle;
        }
    });

    it("PATCH /api/v2/elements/:id/cover switches cover via elementMedia.setCoverMedia and clears on null", async () => {
        const elem = { id: "elem-cov-1", user_id: "user-1", project_id: "proj-1" };
        const links = [
            { element_id: "elem-cov-1", media_id: "m-1", url: "https://cdn.art/1.png", is_cover: true },
            { element_id: "elem-cov-1", media_id: "m-2", url: "https://cdn.art/2.png", is_cover: false },
        ];
        const setCoverCalls = [];
        const clearCoverCalls = [];

        const mockDb = {
            elements: {
                resolveRecord: async () => ({ ...elem }),
                update: async (_id, patch) => Object.assign(elem, patch),
            },
            elementMedia: {
                findByElement: async () => links,
                getCoverMedia: async () => links.find((l) => l.is_cover) || null,
                setCoverMedia: async (eId, mId) => {
                    setCoverCalls.push({ eId, mId });
                    links.forEach((l) => { l.is_cover = l.media_id === mId; });
                    return { element_id: eId, media_id: mId, is_cover: true };
                },
                clearCoverMedia: async (eId) => {
                    clearCoverCalls.push(eId);
                    links.forEach((l) => { l.is_cover = false; });
                },
            },
            media: {},
        };

        const mediaService = new ElementMediaService({
            db: mockDb,
            storageService: {},
            mediaUploadService: { upload: async () => ({ uploaded: [] }) },
            assertOwns: async () => elem,
        });
        const service = new ElementService({ db: mockDb, mediaService, assertOwns: async () => elem });

        const { elementService } = await import("../../../src/container.js");
        const origSetCover = elementService.setElementCover;
        elementService.setElementCover = async (args) => service.setElementCover(args);
        try {
            const r1 = createMockRes();
            await setElementCover(
                { params: { id: "elem-cov-1" }, body: { mediaId: "m-2" }, user: { id: "user-1" } },
                r1.res
            );
            assert.equal(r1.state.statusCode, 200);
            assert.equal(r1.state.body.ok, true);
            assert.equal(r1.state.body.id, "elem-cov-1");
            assert.equal(r1.state.body.cover_media_id, "m-2");
            assert.equal(r1.state.body.cover_media_url, "https://cdn.art/2.png");
            assert.equal("primary_media_id" in r1.state.body, false);
            assert.deepEqual(setCoverCalls, [{ eId: "elem-cov-1", mId: "m-2" }]);

            const r2 = createMockRes();
            await setElementCover(
                { params: { id: "elem-cov-1" }, body: { cover_media_id: null }, user: { id: "user-1" } },
                r2.res
            );
            assert.equal(r2.state.statusCode, 200);
            assert.equal(r2.state.body.cover_media_id, null);
            assert.equal(r2.state.body.cover_media_url, null);
            assert.deepEqual(clearCoverCalls, ["elem-cov-1"]);

            const r3 = createMockRes();
            await setElementCover(
                { params: { id: "elem-cov-1" }, body: { mediaId: "m-unlinked" }, user: { id: "user-1" } },
                r3.res
            );
            assert.equal(r3.state.statusCode, 400);
        } finally {
            elementService.setElementCover = origSetCover;
        }
    });

    it("ElementService.deleteElement & DELETE /api/v2/elements/:id reap ONLY 3-table orphans and never touch workflows", async () => {
        const deletedStorageUrls = [];
        const deletedElementIds = [];
        const reapCalls = [];

        const service = new ElementService({
            db: {
                elements: {
                    resolveRecord: async (id) => ({ id, workflow_id: null, project_id: "proj-1", user_id: "user-1" }),
                    deleteById: async (id) => {
                        deletedElementIds.push(id);
                        return true;
                    },
                },
                elementMedia: {
                    findByElement: async () => [
                        { element_id: "elem-del-1", media_id: "m-orphan" },
                        { element_id: "elem-del-1", media_id: "m-shared" },
                    ],
                    unlinkAndReapOrphan: async (...args) => {
                        assert.equal(args.length, 2, "unlinkAndReapOrphan must be called with exactly 2 args (elementId, mediaId)");
                        const [eId, mId] = args;
                        reapCalls.push({ eId, mId });
                        if (mId === "m-orphan") {
                            return { unlinked: true, is_orphan: true, storage_url: "https://cdn.art/orphan.png", remaining_links: 0, was_cover: false };
                        }
                        return { unlinked: true, is_orphan: false, storage_url: null, remaining_links: 2, was_cover: false };
                    },
                },
                media: {},
            },
            mediaService: {},
            storageService: {
                deleteByUrl: async (url) => deletedStorageUrls.push(url),
            },
            assertOwns: async (resourceType, id, userId) => {
                assert.equal(resourceType, "element");
                assert.equal(userId, "user-1");
                return { id };
            },
        });

        const { elementService } = await import("../../../src/container.js");
        const origDelete = elementService.deleteElement;
        elementService.deleteElement = async (id, userId) => service.deleteElement(id, userId);
        try {
            const { res, state } = createMockRes();
            await deleteElement({ params: { id: "elem-del-1" }, user: { id: "user-1" } }, res);
            assert.equal(state.statusCode, 200);
            assert.equal(state.body.deleted, true);
            assert.equal(state.body.unlinkedMediaCount, 2);
            assert.equal(state.body.deletedOrphanCount, 1);
            assert.deepEqual(deletedStorageUrls, ["https://cdn.art/orphan.png"]);
            assert.deepEqual(deletedElementIds, ["elem-del-1"]);
            assert.equal(reapCalls.length, 2);
        } finally {
            elementService.deleteElement = origDelete;
        }
    });
});
}
