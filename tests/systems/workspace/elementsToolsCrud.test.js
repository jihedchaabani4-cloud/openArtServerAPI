import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { CrudServiceError, AppError } from "#shared";
import { configureWorkspaceOwnership } from "#workspace/tools";
import * as elementsTools from "#workspace/tools";
import {
    ElementService,
    ElementMediaService,
    ElementsValidationError,
    ElementsNotFoundError,
    ElementsUnauthorizedError,
    configureWorkspace,
} from "#workspace/tools";

const PROJECT_ID = "10000000-0000-4000-8000-000000000001";
const OTHER_PROJECT_ID = "10000000-0000-4000-8000-000000000002";
const USER_ID = "20000000-0000-4000-8000-000000000001";
const OTHER_USER_ID = "20000000-0000-4000-8000-000000000002";
const ELEMENT_ID_1 = "30000000-0000-4000-8000-000000000001";
const ELEMENT_ID_2 = "30000000-0000-4000-8000-000000000002";
const MISSING_ELEMENT_ID = "30000000-0000-4000-8000-000000000099";

const FORBIDDEN_LEGACY_KEYS = [
    "role",
    "is_primary",
    "isPrimary",
    "primary_media_id",
    "primaryMediaId",
    "primary_media_url",
    "primaryMediaUrl",
];

function assertNoLegacyKeys(obj, label = "DTO") {
    assert.ok(obj && typeof obj === "object", `${label} must be an object`);
    for (const key of FORBIDDEN_LEGACY_KEYS) {
        assert.equal(
            Object.prototype.hasOwnProperty.call(obj, key),
            false,
            `${label} must not expose forbidden legacy key "${key}"`
        );
    }
}

function createInMemoryElementHarness() {
    const projects = new Map([
        [PROJECT_ID, { id: PROJECT_ID, user_id: USER_ID }],
        [OTHER_PROJECT_ID, { id: OTHER_PROJECT_ID, user_id: OTHER_USER_ID }],
    ]);
    const elements = [];
    const media = [];
    const elementMedia = [];
    const deletedStorageUrls = [];
    let elemSeq = 10;
    let mediaSeq = 10;

    const assertOwns = async (resourceType, id, userId) => {
        if (!userId || userId === "anonymous") {
            throw new AppError("Authentication required", 401);
        }
        if (resourceType === "project") {
            const p = projects.get(id);
            if (!p || p.user_id !== userId) {
                throw new AppError("Project not found", 404);
            }
            return p;
        }
        if (resourceType === "element") {
            const el = elements.find((e) => e.id === id);
            if (!el || el.user_id !== userId) {
                throw new AppError("Element not found", 404);
            }
            return el;
        }
        if (resourceType === "media") {
            const m = media.find((item) => item.id === id);
            if (!m || (m.user_id && m.user_id !== userId)) {
                throw new AppError("Media not found", 404);
            }
            return m;
        }
        throw new AppError("Resource not found", 404);
    };

    const db = {
        elements: {
            async create(payload) {
                elemSeq += 1;
                const row = {
                    id: `30000000-0000-4000-8000-${String(elemSeq).padStart(12, "0")}`,
                    create_time: new Date().toISOString(),
                    guidelines: "",
                    is_favorited: false,
                    tags: [],
                    ...payload,
                };
                elements.push(row);
                return { ...row };
            },
            async resolveRecord(id) {
                const found = elements.find((e) => e.id === id);
                return found ? { ...found } : null;
            },
            async findById(id) {
                const found = elements.find((e) => e.id === id);
                return found ? { ...found } : null;
            },
            async findByProject(projectId) {
                return elements.filter((e) => e.project_id === projectId).map((e) => ({ ...e }));
            },
            async update(id, patch) {
                const idx = elements.findIndex((e) => e.id === id);
                if (idx === -1) return null;
                elements[idx] = { ...elements[idx], ...patch };
                return { ...elements[idx] };
            },
            async deleteById(id) {
                const idx = elements.findIndex((e) => e.id === id);
                if (idx === -1) return null;
                const [removed] = elements.splice(idx, 1);
                return removed;
            },
        },
        media: {
            async createMedia(payload) {
                mediaSeq += 1;
                const row = {
                    id: `40000000-0000-4000-8000-${String(mediaSeq).padStart(12, "0")}`,
                    status: "success",
                    user_id: USER_ID,
                    create_time: new Date().toISOString(),
                    ...payload,
                };
                media.push(row);
                return { ...row };
            },
            async findById(id) {
                const found = media.find((m) => m.id === id);
                return found ? { ...found } : null;
            },
            async deleteById(id) {
                const idx = media.findIndex((m) => m.id === id);
                if (idx !== -1) media.splice(idx, 1);
                return true;
            },
        },
        elementMedia: {
            async findByElement(elementId) {
                return elementMedia
                    .filter((l) => l.element_id === elementId)
                    .map((l) => {
                        const m = media.find((item) => item.id === l.media_id);
                        return {
                            ...(m || {}),
                            id: l.media_id,
                            media_id: l.media_id,
                            mediaId: l.media_id,
                            element_id: l.element_id,
                            elementId: l.element_id,
                            is_cover: Boolean(l.is_cover),
                            isCover: Boolean(l.is_cover),
                            created_at: l.created_at,
                        };
                    });
            },
            async findByElementIds(elementIds = []) {
                const idSet = new Set(elementIds);
                return elementMedia
                    .filter((l) => idSet.has(l.element_id))
                    .map((l) => {
                        const m = media.find((item) => item.id === l.media_id);
                        return {
                            ...(m || {}),
                            id: l.media_id,
                            media_id: l.media_id,
                            mediaId: l.media_id,
                            element_id: l.element_id,
                            elementId: l.element_id,
                            is_cover: Boolean(l.is_cover),
                            isCover: Boolean(l.is_cover),
                            created_at: l.created_at,
                        };
                    });
            },
            async getCoverMedia(elementId) {
                const link = elementMedia.find((l) => l.element_id === elementId && l.is_cover === true);
                if (!link) return null;
                const m = media.find((item) => item.id === link.media_id);
                return {
                    ...(m || {}),
                    id: link.media_id,
                    media_id: link.media_id,
                    element_id: link.element_id,
                    is_cover: true,
                    isCover: true,
                };
            },
            async attachMedia({ elementId, mediaId, maxAllowed = 6, autoCover = true }) {
                const existing = elementMedia.find(
                    (l) => l.element_id === elementId && l.media_id === mediaId
                );
                const current = elementMedia.filter((l) => l.element_id === elementId);
                if (existing) {
                    return {
                        element_id: elementId,
                        media_id: mediaId,
                        is_cover: Boolean(existing.is_cover),
                        current_count: current.length,
                        max_allowed: maxAllowed,
                        is_existing: true,
                    };
                }
                if (maxAllowed !== null && current.length >= maxAllowed) {
                    const err = new Error(`Maximum ${maxAllowed} reference images allowed per element`);
                    err.code = "23514";
                    err.hint = "element_media_quota_exceeded";
                    throw err;
                }
                const hasCover = current.some((l) => l.is_cover === true);
                const isCover = Boolean(autoCover && !hasCover);
                elementMedia.push({
                    element_id: elementId,
                    media_id: mediaId,
                    is_cover: isCover,
                    created_at: new Date().toISOString(),
                });
                return {
                    element_id: elementId,
                    media_id: mediaId,
                    is_cover: isCover,
                    current_count: current.length + 1,
                    max_allowed: maxAllowed,
                    is_existing: false,
                };
            },
            async setCoverMedia(elementId, mediaId) {
                const target = elementMedia.find(
                    (l) => l.element_id === elementId && l.media_id === mediaId
                );
                if (!target) {
                    const err = new Error(`Media ${mediaId} is not associated with element ${elementId}`);
                    err.statusCode = 404;
                    throw err;
                }
                for (const row of elementMedia) {
                    if (row.element_id === elementId) {
                        row.is_cover = row.media_id === mediaId;
                    }
                }
                return { element_id: elementId, media_id: mediaId, is_cover: true };
            },
            async clearCoverMedia(elementId) {
                for (const row of elementMedia) {
                    if (row.element_id === elementId) {
                        row.is_cover = false;
                    }
                }
            },
            async unlinkAndReapOrphan(elementId, mediaId) {
                const idx = elementMedia.findIndex(
                    (l) => l.element_id === elementId && l.media_id === mediaId
                );
                if (idx === -1) {
                    return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: 0, was_cover: false };
                }
                const [removed] = elementMedia.splice(idx, 1);
                const remaining = elementMedia.filter((l) => l.media_id === mediaId).length;
                const mediaRow = media.find((m) => m.id === mediaId);
                const isOrphan = remaining === 0;
                if (isOrphan) {
                    const mIdx = media.findIndex((m) => m.id === mediaId);
                    if (mIdx !== -1) media.splice(mIdx, 1);
                }
                // Zero auto-promotion: remaining links keep their existing is_cover flags untouched
                return {
                    unlinked: true,
                    is_orphan: isOrphan,
                    storage_url: isOrphan ? mediaRow?.url || null : null,
                    remaining_links: remaining,
                    was_cover: Boolean(removed.is_cover),
                };
            },
        },
    };

    const mediaUploadService = {
        async upload({ files }) {
            return {
                uploaded: files.map((f, idx) => ({
                    url: typeof f === "string" ? f : `https://cdn.example.com/elements/upload-${mediaSeq + idx + 1}.png`,
                    storageKey: `elements/upload-${mediaSeq + idx + 1}.png`,
                    width: 1024,
                    height: 1024,
                    media_type: "image",
                    mime_type: "image/png",
                })),
            };
        },
        async discard() {
            return {};
        },
    };

    const storageService = {
        async deleteByUrl(url) {
            deletedStorageUrls.push(url);
        },
    };

    const elementMediaService = new ElementMediaService({
        db,
        storageService,
        mediaUploadService,
        assertOwns,
    });

    const elementService = new ElementService({
        db,
        mediaService: elementMediaService,
        analysisService: { analyzeElement: async () => ({ ok: true }) },
        storageService,
        assertOwns,
    });

    return {
        db,
        elements,
        media,
        elementMedia,
        deletedStorageUrls,
        elementService,
        elementMediaService,
        assertOwns,
    };
}

describe("Elements Basic CRUD & Cover-Media Tools (Ticket #31)", () => {
    let harness;

    beforeEach(() => {
        harness = createInMemoryElementHarness();
        configureWorkspace({
            elementService: harness.elementService,
            elementMediaService: harness.elementMediaService,
        });
    });

    afterEach(() => {
        configureWorkspace({ elementService: null, elementMediaService: null });
        configureWorkspaceOwnership({ resolvers: null });
    });

    describe("1. createElement", () => {
        it("validates required projectId, userId, and name with ElementsValidationError", async () => {
            await assert.rejects(
                () => elementsTools.createElement({ userId: USER_ID, name: "Neon Sword" }),
                (err) => err instanceof ElementsValidationError && err.field === "projectId"
            );

            await assert.rejects(
                () => elementsTools.createElement({ projectId: PROJECT_ID, name: "Neon Sword" }),
                (err) => err instanceof ElementsValidationError && err.field === "userId"
            );

            await assert.rejects(
                () => elementsTools.createElement({ projectId: PROJECT_ID, userId: USER_ID, name: "   " }),
                (err) => err instanceof ElementsValidationError && err.field === "name"
            );
        });

        it("creates a standalone Element with plain DTO payload and attaches initial images with auto-cover", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Cyber Katana",
                description: "Plasma edge blade",
                elementType: "prop",
                tags: ["weapon", "sci-fi"],
                imageUrls: [
                    "https://cdn.example.com/katana-1.png",
                    "https://cdn.example.com/katana-2.png",
                ],
            });

            assert.ok(created.element?.id);
            assert.equal(created.element.name, "Cyber Katana");
            assert.equal(created.element.element_type, "prop");
            assert.equal(created.element.project_id, PROJECT_ID);
            assert.equal(created.element.user_id, USER_ID);
            assert.equal(created.media.length, 2);
            assert.equal(created.media[0].is_cover, true);
            assert.equal(created.media[1].is_cover, false);
            assert.equal(created.element.cover_media_id, created.media[0].id);
            assert.equal(created.element.cover_media_url, "https://cdn.example.com/katana-1.png");

            assertNoLegacyKeys(created.element, "created.element");
            for (const item of created.media) {
                assertNoLegacyKeys(item, "created.media[]");
            }
        });

        it("rejects creating an element in a project owned by another user", async () => {
            await assert.rejects(
                () =>
                    elementsTools.createElement({
                        projectId: OTHER_PROJECT_ID,
                        userId: USER_ID,
                        name: "Unauthorized Prop",
                    }),
                (err) => err.statusCode === 404 || err.statusCode === 403
            );
        });
    });

    describe("2. getElementById", () => {
        it("validates required elementId with ElementsValidationError", async () => {
            await assert.rejects(
                () => elementsTools.getElementById({}),
                (err) => err instanceof ElementsValidationError && err.field === "elementId"
            );

            await assert.rejects(
                () => elementsTools.getElementById({ elementId: "  " }),
                (err) => err instanceof ElementsValidationError && err.field === "elementId"
            );
        });

        it("returns hydrated Element DTO with media[].is_cover, cover_media_id, cover_media_url, and zero legacy keys", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Vintage Jacket",
                elementType: "outfit",
                imageUrls: [
                    "https://cdn.example.com/jacket-cover.png",
                    "https://cdn.example.com/jacket-side.png",
                ],
            });

            const fetched = await elementsTools.getElementById({
                elementId: created.element.id,
                userId: USER_ID,
            });

            assert.ok(fetched);
            assert.equal(fetched.id, created.element.id);
            assert.equal(fetched.name, "Vintage Jacket");
            assert.equal(fetched.cover_media_id, created.media[0].id);
            assert.equal(fetched.cover_media_url, "https://cdn.example.com/jacket-cover.png");
            assert.equal(Array.isArray(fetched.media), true);
            assert.equal(fetched.media.length, 2);
            assert.equal(fetched.media[0].is_cover, true);
            assert.equal(fetched.media[1].is_cover, false);

            assertNoLegacyKeys(fetched, "fetched element");
            for (const m of fetched.media) {
                assertNoLegacyKeys(m, "fetched element media[]");
            }
        });

        it("returns null when element is not found (and converts ElementsNotFoundError to null while propagating auth/infra errors)", async () => {
            const missing = await elementsTools.getElementById({
                elementId: MISSING_ELEMENT_ID,
            });
            assert.equal(missing, null);

            const notFoundService = {
                async getElementById() {
                    throw new ElementsNotFoundError("Missing", { elementId: MISSING_ELEMENT_ID });
                },
            };
            const converted = await elementsTools.getElementById({
                elementId: MISSING_ELEMENT_ID,
                elementService: notFoundService,
            });
            assert.equal(converted, null);

            const unauthService = {
                async getElementById() {
                    throw new ElementsUnauthorizedError("Forbidden", { elementId: ELEMENT_ID_1, userId: OTHER_USER_ID });
                },
            };
            await assert.rejects(
                () =>
                    elementsTools.getElementById({
                        elementId: ELEMENT_ID_1,
                        userId: OTHER_USER_ID,
                        elementService: unauthService,
                    }),
                (err) => err instanceof ElementsUnauthorizedError && err.statusCode === 403
            );

            const infraService = {
                async getElementById() {
                    throw new Error("DB connection lost");
                },
            };
            await assert.rejects(
                () =>
                    elementsTools.getElementById({
                        elementId: ELEMENT_ID_1,
                        elementService: infraService,
                    }),
                /DB connection lost/
            );
        });

        it("enforces fail-closed ownership when userId is provided", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Private Prop",
            });

            await assert.rejects(
                () =>
                    elementsTools.getElementById({
                        elementId: created.element.id,
                        userId: OTHER_USER_ID,
                    }),
                (err) => err.statusCode === 404 || err.statusCode === 403
            );
        });

        it("supports repository-override hydration with fail-closed ownership and strips legacy fields", async () => {
            const rawEl = {
                id: ELEMENT_ID_1,
                project_id: PROJECT_ID,
                user_id: USER_ID,
                name: "Repo Hydrated Element",
                description: "Loaded via repo override",
                is_favorited: false,
                primary_media_id: "legacy-should-strip",
                role: "legacy-role",
            };
            const rawLinks = [
                {
                    element_id: ELEMENT_ID_1,
                    media_id: "m-repo-1",
                    is_cover: false,
                    is_primary: true,
                    role: "reference",
                },
                {
                    element_id: ELEMENT_ID_1,
                    media_id: "m-repo-2",
                    is_cover: true,
                },
            ];
            const mediaById = new Map([
                ["m-repo-1", { id: "m-repo-1", url: "https://cdn.example.com/r1.png", status: "success" }],
                ["m-repo-2", { id: "m-repo-2", url: "https://cdn.example.com/r2.png", status: "success" }],
            ]);

            configureWorkspaceOwnership({
                resolvers: {
                    element: async (id, uid) => (id === ELEMENT_ID_1 && uid === USER_ID ? rawEl : null),
                },
            });

            const elementRepo = { resolveRecord: async (id) => (id === ELEMENT_ID_1 ? rawEl : null) };
            const elemMediaRepo = { findByElement: async (id) => (id === ELEMENT_ID_1 ? rawLinks : []) };
            const mediaRepo = { findById: async (id) => mediaById.get(id) || null };

            const result = await elementsTools.getElementById({
                elementId: ELEMENT_ID_1,
                userId: USER_ID,
                elementRepository: elementRepo,
                elementMediaRepository: elemMediaRepo,
                mediaRepository: mediaRepo,
            });

            assert.ok(result);
            assert.equal(result.id, ELEMENT_ID_1);
            assert.equal(result.cover_media_id, "m-repo-2");
            assert.equal(result.cover_media_url, "https://cdn.example.com/r2.png");
            assert.equal(result.media.length, 2);
            assert.equal(result.media[0].is_cover, false);
            assert.equal(result.media[1].is_cover, true);
            assertNoLegacyKeys(result, "repo hydrated element");
            for (const item of result.media) {
                assertNoLegacyKeys(item, "repo hydrated element media[]");
            }

            await assert.rejects(
                () =>
                    elementsTools.getElementById({
                        elementId: ELEMENT_ID_1,
                        userId: OTHER_USER_ID,
                        elementRepository: elementRepo,
                        elementMediaRepository: elemMediaRepo,
                        mediaRepository: mediaRepo,
                    }),
                (err) => err.statusCode === 404 || err.statusCode === 403
            );
        });
    });

    describe("3. listProjectElements", () => {
        it("validates required projectId with ElementsValidationError", async () => {
            await assert.rejects(
                () => elementsTools.listProjectElements({}),
                (err) => err instanceof ElementsValidationError && err.field === "projectId"
            );

            await assert.rejects(
                () => elementsTools.listProjectElements({ projectId: "" }),
                (err) => err instanceof ElementsValidationError && err.field === "projectId"
            );
        });

        it("returns hydrated Element DTOs for the project with pure cover resolution and zero legacy keys", async () => {
            const e1 = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Helmet",
                imageUrls: ["https://cdn.example.com/helmet.png"],
            });
            const e2 = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Cloak",
            });

            const list = await elementsTools.listProjectElements({
                projectId: PROJECT_ID,
                userId: USER_ID,
            });

            assert.equal(list.length, 2);
            const helmet = list.find((item) => item.id === e1.element.id);
            const cloak = list.find((item) => item.id === e2.element.id);
            assert.ok(helmet);
            assert.ok(cloak);
            assert.equal(helmet.cover_media_id, e1.media[0].id);
            assert.equal(helmet.cover_media_url, "https://cdn.example.com/helmet.png");
            assert.equal(helmet.reference_images_count, 1);
            assert.equal(Array.isArray(helmet.media), true, "default ElementService path must return hydrated media[]");
            assert.equal(helmet.media.length, 1);
            assert.equal(helmet.media[0].id, e1.media[0].id);
            assert.equal(helmet.media[0].url, "https://cdn.example.com/helmet.png");
            assert.equal(helmet.media[0].is_cover, true);
            assertNoLegacyKeys(helmet.media[0], "listed helmet media[]");

            assert.equal(cloak.cover_media_id, null);
            assert.equal(cloak.cover_media_url, null);
            assert.equal(cloak.reference_images_count, 0);
            assert.deepEqual(cloak.media, []);

            for (const item of list) {
                assertNoLegacyKeys(item, "listed element");
                assert.equal(Array.isArray(item.media), true);
                for (const m of item.media) {
                    assertNoLegacyKeys(m, "listed element media[]");
                }
            }
        });

        it("enforces project ownership when userId is provided", async () => {
            await assert.rejects(
                () =>
                    elementsTools.listProjectElements({
                        projectId: PROJECT_ID,
                        userId: OTHER_USER_ID,
                    }),
                (err) => err.statusCode === 404 || err.statusCode === 403
            );
        });

        it("supports repository-override hydration with project ownership check", async () => {
            const rawElements = [
                { id: ELEMENT_ID_1, project_id: PROJECT_ID, user_id: USER_ID, name: "Shield", is_favorited: true },
                { id: ELEMENT_ID_2, project_id: PROJECT_ID, user_id: USER_ID, name: "Boots", is_favorited: false },
            ];
            const rawLinks = [
                {
                    element_id: ELEMENT_ID_1,
                    media_id: "m-shield-1",
                    url: "https://cdn.example.com/shield.png",
                    status: "success",
                    is_cover: true,
                    role: "legacy-role",
                },
            ];

            configureWorkspaceOwnership({
                resolvers: {
                    project: async (id, uid) => (id === PROJECT_ID && uid === USER_ID ? { id } : null),
                },
            });

            const elementRepo = { findByProject: async (pid) => (pid === PROJECT_ID ? rawElements : []) };
            const elemMediaRepo = { findByElementIds: async () => rawLinks };

            const list = await elementsTools.listProjectElements({
                projectId: PROJECT_ID,
                userId: USER_ID,
                elementRepository: elementRepo,
                elementMediaRepository: elemMediaRepo,
            });

            assert.equal(list.length, 2);
            assert.equal(list[0].cover_media_id, "m-shield-1");
            assert.equal(list[0].cover_media_url, "https://cdn.example.com/shield.png");
            assert.equal(list[0].media.length, 1);
            assert.equal(list[0].media[0].is_cover, true);
            assertNoLegacyKeys(list[0], "repo listed element");
            assertNoLegacyKeys(list[0].media[0], "repo listed element media");
            assert.equal(list[1].cover_media_id, null);

            await assert.rejects(
                () =>
                    elementsTools.listProjectElements({
                        projectId: PROJECT_ID,
                        userId: OTHER_USER_ID,
                        elementRepository: elementRepo,
                        elementMediaRepository: elemMediaRepo,
                    }),
                (err) => err.statusCode === 404 || err.statusCode === 403
            );
        });
    });

    describe("4. updateElement", () => {
        it("validates required elementId, userId, and plain-object updates with ElementsValidationError", async () => {
            await assert.rejects(
                () => elementsTools.updateElement({ userId: USER_ID, updates: { name: "New" } }),
                (err) => err instanceof ElementsValidationError && err.field === "elementId"
            );

            await assert.rejects(
                () => elementsTools.updateElement({ elementId: ELEMENT_ID_1, updates: { name: "New" } }),
                (err) => err instanceof ElementsValidationError && err.field === "userId"
            );

            await assert.rejects(
                () => elementsTools.updateElement({ elementId: ELEMENT_ID_1, userId: USER_ID, updates: ["bad"] }),
                (err) => err instanceof ElementsValidationError && err.field === "updates"
            );
        });

        it("updates partial element fields through ElementService and returns a clean Element DTO", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Old Name",
                description: "Initial desc",
                imageUrls: ["https://cdn.example.com/item-cover.png"],
            });

            const updated = await elementsTools.updateElement({
                elementId: created.element.id,
                userId: USER_ID,
                updates: {
                    name: "Refined Name",
                    description: "Updated desc",
                    guidelines: ["Keep metallic sheen", "No rust"],
                    is_favorited: true,
                },
            });

            assert.equal(updated.id, created.element.id);
            assert.equal(updated.name, "Refined Name");
            assert.equal(updated.description, "Updated desc");
            assert.equal(updated.guidelines, "Keep metallic sheen\nNo rust");
            assert.equal(updated.is_favorited, true);
            assert.equal(updated.cover_media_id, created.media[0].id);
            assert.equal(updated.cover_media_url, "https://cdn.example.com/item-cover.png");
            assertNoLegacyKeys(updated, "updated element");
        });

        it("rejects updates from a non-owner user", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Owner Only",
            });

            await assert.rejects(
                () =>
                    elementsTools.updateElement({
                        elementId: created.element.id,
                        userId: OTHER_USER_ID,
                        updates: { name: "Hijacked" },
                    }),
                (err) => err.statusCode === 404 || err.statusCode === 403
            );
        });
    });

    describe("5. deleteElement", () => {
        it("validates required elementId and userId with ElementsValidationError", async () => {
            await assert.rejects(
                () => elementsTools.deleteElement({ userId: USER_ID }),
                (err) => err instanceof ElementsValidationError && err.field === "elementId"
            );

            await assert.rejects(
                () => elementsTools.deleteElement({ elementId: ELEMENT_ID_1 }),
                (err) => err instanceof ElementsValidationError && err.field === "userId"
            );
        });

        it("deletes element, unlinks media, reaps orphans, and cleans orphan storage", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Ephemeral Prop",
                imageUrls: [
                    "https://cdn.example.com/prop-1.png",
                    "https://cdn.example.com/prop-2.png",
                ],
            });

            const res = await elementsTools.deleteElement({
                elementId: created.element.id,
                userId: USER_ID,
            });

            assert.equal(res.elementId, created.element.id);
            assert.equal(res.unlinkedMediaCount, 2);
            assert.equal(res.deletedOrphanCount, 2);
            assert.deepEqual(harness.deletedStorageUrls.sort(), [
                "https://cdn.example.com/prop-1.png",
                "https://cdn.example.com/prop-2.png",
            ]);

            const afterDelete = await elementsTools.getElementById({
                elementId: created.element.id,
            });
            assert.equal(afterDelete, null);
        });

        it("rejects deleting an element owned by another user", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Protected Prop",
            });

            await assert.rejects(
                () =>
                    elementsTools.deleteElement({
                        elementId: created.element.id,
                        userId: OTHER_USER_ID,
                    }),
                (err) => err.statusCode === 404 || err.statusCode === 403
            );
        });
    });

    describe("6. addElementMedia", () => {
        it("validates required elementId, userId, and media source with ElementsValidationError", async () => {
            await assert.rejects(
                () => elementsTools.addElementMedia({ userId: USER_ID, imageUrl: "https://cdn.example.com/a.png" }),
                (err) => err instanceof ElementsValidationError && err.field === "elementId"
            );

            await assert.rejects(
                () => elementsTools.addElementMedia({ elementId: ELEMENT_ID_1, imageUrl: "https://cdn.example.com/a.png" }),
                (err) => err instanceof ElementsValidationError && err.field === "userId"
            );

            await assert.rejects(
                () => elementsTools.addElementMedia({ elementId: ELEMENT_ID_1, userId: USER_ID }),
                (err) => err instanceof ElementsValidationError
            );

            await assert.rejects(
                () => elementsTools.addElementMedia({ elementId: ELEMENT_ID_1, userId: USER_ID, mediaId: "   " }),
                (err) => err instanceof ElementsValidationError && err.field === "media"
            );

            await assert.rejects(
                () => elementsTools.addElementMedia({ elementId: ELEMENT_ID_1, userId: USER_ID, imageUrl: "  \t\n  " }),
                (err) => err instanceof ElementsValidationError && err.field === "media"
            );

            // Trims padded imageUrl before forwarding to ElementService
            const received = [];
            const fakeService = {
                async addImageToElement(args) {
                    received.push(args);
                    return { ok: true, media: { id: "m-trimmed", url: args.imageUrl, is_cover: true } };
                },
            };
            const trimmedRes = await elementsTools.addElementMedia({
                elementId: ELEMENT_ID_1,
                userId: USER_ID,
                imageUrl: "  https://cdn.example.com/trimmed.png  ",
                elementService: fakeService,
            });
            assert.equal(trimmedRes.ok, true);
            assert.equal(received[0].imageUrl, "https://cdn.example.com/trimmed.png");
            assert.equal(received[0].mediaId, null);
        });

        it("attaches media with pure is_cover auto-cover on first image and enforces flat max 6 images", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Six Slot Element",
            });

            const attached = [];
            for (let i = 1; i <= 6; i += 1) {
                const res = await elementsTools.addElementMedia({
                    elementId: created.element.id,
                    userId: USER_ID,
                    imageUrl: `https://cdn.example.com/ref-${i}.png`,
                    projectId: PROJECT_ID,
                });
                assert.equal(res.ok, true);
                assert.equal(res.media.is_cover, i === 1);
                assertNoLegacyKeys(res.media, `added media #${i}`);
                attached.push(res.media);
            }

            assert.equal(attached.length, 6);

            await assert.rejects(
                () =>
                    elementsTools.addElementMedia({
                        elementId: created.element.id,
                        userId: USER_ID,
                        imageUrl: "https://cdn.example.com/ref-7.png",
                        projectId: PROJECT_ID,
                    }),
                (err) => err.errorCode === "LIMIT_EXCEEDED" || err.statusCode === 400
            );
        });

        it("rejects attaching media to an element owned by another user", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Locked Element",
            });

            await assert.rejects(
                () =>
                    elementsTools.addElementMedia({
                        elementId: created.element.id,
                        userId: OTHER_USER_ID,
                        imageUrl: "https://cdn.example.com/hijack.png",
                    }),
                (err) => err.statusCode === 404 || err.statusCode === 403
            );
        });
    });

    describe("7. removeElementMedia", () => {
        it("validates required elementId, mediaId, and userId with ElementsValidationError", async () => {
            await assert.rejects(
                () => elementsTools.removeElementMedia({ mediaId: "m-1", userId: USER_ID }),
                (err) => err instanceof ElementsValidationError && err.field === "elementId"
            );

            await assert.rejects(
                () => elementsTools.removeElementMedia({ elementId: ELEMENT_ID_1, userId: USER_ID }),
                (err) => err instanceof ElementsValidationError && err.field === "mediaId"
            );

            await assert.rejects(
                () => elementsTools.removeElementMedia({ elementId: ELEMENT_ID_1, mediaId: "m-1" }),
                (err) => err instanceof ElementsValidationError && err.field === "userId"
            );
        });

        it("removes the cover image with zero auto-promotion so cover_media_id becomes null", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Cover Removal Element",
                imageUrls: [
                    "https://cdn.example.com/cover-1.png",
                    "https://cdn.example.com/second-2.png",
                ],
            });

            const coverId = created.media[0].id;
            const secondId = created.media[1].id;

            const removed = await elementsTools.removeElementMedia({
                elementId: created.element.id,
                mediaId: coverId,
                userId: USER_ID,
            });

            assert.equal(removed.ok, true);
            assert.equal(removed.deletedMediaId, coverId);
            assert.deepEqual(harness.deletedStorageUrls, ["https://cdn.example.com/cover-1.png"]);

            const after = await elementsTools.getElementById({
                elementId: created.element.id,
                userId: USER_ID,
            });

            assert.equal(after.cover_media_id, null);
            assert.equal(after.cover_media_url, null);
            assert.equal(after.media.length, 1);
            assert.equal(after.media[0].id, secondId);
            assert.equal(after.media[0].is_cover, false);
            assertNoLegacyKeys(after, "element after cover removal");
            assertNoLegacyKeys(after.media[0], "remaining media after cover removal");
        });

        it("rejects removing media by a non-owner user", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Owned Media Element",
                imageUrls: ["https://cdn.example.com/owned.png"],
            });

            await assert.rejects(
                () =>
                    elementsTools.removeElementMedia({
                        elementId: created.element.id,
                        mediaId: created.media[0].id,
                        userId: OTHER_USER_ID,
                    }),
                (err) => err.statusCode === 404 || err.statusCode === 403
            );
        });
    });

    describe("8. setElementCover", () => {
        it("validates required elementId, mediaId, and userId with ElementsValidationError", async () => {
            await assert.rejects(
                () => elementsTools.setElementCover({ mediaId: "m-1", userId: USER_ID }),
                (err) => err instanceof ElementsValidationError && err.field === "elementId"
            );

            await assert.rejects(
                () => elementsTools.setElementCover({ elementId: ELEMENT_ID_1, userId: USER_ID }),
                (err) => err instanceof ElementsValidationError && err.field === "mediaId"
            );

            await assert.rejects(
                () => elementsTools.setElementCover({ elementId: ELEMENT_ID_1, mediaId: "  ", userId: USER_ID }),
                (err) => err instanceof ElementsValidationError && err.field === "mediaId"
            );

            await assert.rejects(
                () => elementsTools.setElementCover({ elementId: ELEMENT_ID_1, mediaId: "m-1" }),
                (err) => err instanceof ElementsValidationError && err.field === "userId"
            );
        });

        it("switches cover to another linked media and supports explicit cover clearing via mediaId: null", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Cover Switch Element",
                imageUrls: [
                    "https://cdn.example.com/img-1.png",
                    "https://cdn.example.com/img-2.png",
                ],
            });

            const m1 = created.media[0].id;
            const m2 = created.media[1].id;

            const switched = await elementsTools.setElementCover({
                elementId: created.element.id,
                mediaId: m2,
                userId: USER_ID,
            });

            assert.equal(switched.cover_media_id, m2);
            assert.equal(switched.cover_media_url, "https://cdn.example.com/img-2.png");
            assertNoLegacyKeys(switched, "switched cover element");

            const hydratedAfterSwitch = await elementsTools.getElementById({
                elementId: created.element.id,
                userId: USER_ID,
            });
            assert.equal(hydratedAfterSwitch.cover_media_id, m2);
            assert.equal(hydratedAfterSwitch.media.find((m) => m.id === m1).is_cover, false);
            assert.equal(hydratedAfterSwitch.media.find((m) => m.id === m2).is_cover, true);

            const cleared = await elementsTools.setElementCover({
                elementId: created.element.id,
                mediaId: null,
                userId: USER_ID,
            });
            assert.equal(cleared.cover_media_id, null);
            assert.equal(cleared.cover_media_url, null);
            assertNoLegacyKeys(cleared, "cleared cover element");

            const hydratedAfterClear = await elementsTools.getElementById({
                elementId: created.element.id,
                userId: USER_ID,
            });
            assert.equal(hydratedAfterClear.cover_media_id, null);
            assert.equal(hydratedAfterClear.cover_media_url, null);
            assert.equal(hydratedAfterClear.media.every((m) => m.is_cover === false), true);
        });

        it("rejects unlinked media IDs and non-owner users", async () => {
            const created = await elementsTools.createElement({
                projectId: PROJECT_ID,
                userId: USER_ID,
                name: "Cover Guard Element",
                imageUrls: ["https://cdn.example.com/only-1.png"],
            });

            await assert.rejects(
                () =>
                    elementsTools.setElementCover({
                        elementId: created.element.id,
                        mediaId: "40000000-0000-4000-8000-999999999999",
                        userId: USER_ID,
                    }),
                (err) => err instanceof CrudServiceError && err.statusCode === 400
            );

            await assert.rejects(
                () =>
                    elementsTools.setElementCover({
                        elementId: created.element.id,
                        mediaId: created.media[0].id,
                        userId: OTHER_USER_ID,
                    }),
                (err) => err.statusCode === 404 || err.statusCode === 403
            );
        });
    });
});
