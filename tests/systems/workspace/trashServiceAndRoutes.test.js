import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { TrashService, FolderRepository, FolderService, ProjectReadService, configureWorkspace } from "#workspace/tools";
import {
    MediaConflictError,
    AssetRepository,
    AssetService,
    AssetAuthorizationService,
    ElementRepository,
    CharacterRepository,
} from "#media/tools";
import { assertOwns, configureOwnershipResolvers } from "#identity/tools";
import { resetLimitersForTest } from "../../../src/systems/identity/internal/middleware/rateLimit.js";
import { supabase, supabaseAdmin } from "#shared/db/supabase.js";
import express from "express";
import http from "node:http";
import { trashRouter } from "#workspace/api";
import { v1ErrorHandler, v1NotFoundHandler } from "../../../src/api/v1/middleware/v1ErrorHandler.js";
import { encodeCursor } from "#shared";
import { db, createOwnershipResolvers, assetService, trashService as containerTrashService } from "../../../src/container.js";
const setDb = (targetDb) => configureOwnershipResolvers(createOwnershipResolvers(targetDb));
import { rateLimitRedisConnection, redisConnection, workerRedisConnection } from "#shared/redis";
import { assetsRouter, elementsRouter, charactersRouter } from "#media/api";

// ─── Source: trashMigrationAndService.test.js ───
{
describe("T1: AssetRepository Soft-Delete (assets.deleted_at) and TrashService", () => {
    it("AssetRepository soft-delete lifecycle scopes operations on public.assets.deleted_at idempotently", async () => {
        const repo = new AssetRepository();
        const assetsTable = [
            { id: "wf-1", user_id: "user-1", project_id: "proj-1", display_name: "Sunset", deleted_at: null },
            { id: "wf-2", user_id: "user-1", project_id: "proj-1", display_name: "Dawn", deleted_at: null },
            { id: "wf-3", user_id: "user-2", project_id: "proj-2", display_name: "Other", deleted_at: null },
        ];

        repo.client = () => ({
            from: (table) => {
                assert.equal(table, "assets");
                return {
                    update: (patch) => {
                        const filters = [];
                        const chain = {
                            eq: (col, val) => { filters.push((r) => r[col] === val); return chain; },
                            in: (col, vals) => { filters.push((r) => vals.includes(r[col])); return chain; },
                            is: (col, val) => { filters.push((r) => (r[col] ?? null) === val); return chain; },
                            not: (col, op, val) => {
                                if (op === "is" && val === null) filters.push((r) => r[col] !== null && r[col] !== undefined);
                                return chain;
                            },
                            select: () => {
                                const updated = [];
                                for (const row of assetsTable) {
                                    if (filters.every((fn) => fn(row))) {
                                        Object.assign(row, patch);
                                        updated.push({ ...row });
                                    }
                                }
                                return {
                                    maybeSingle: async () => ({ data: updated[0] || null, error: null }),
                                    then: (resolve) => resolve({ data: updated, error: null }),
                                };
                            },
                        };
                        return chain;
                    },
                    select: () => {
                        const filters = [];
                        const chain = {
                            eq: (col, val) => { filters.push((r) => r[col] === val); return chain; },
                            in: (col, vals) => { filters.push((r) => vals.includes(r[col])); return chain; },
                            not: (col, op, val) => {
                                if (op === "is" && val === null) filters.push((r) => r[col] !== null && r[col] !== undefined);
                                return chain;
                            },
                            then: (resolve) => resolve({
                                data: assetsTable.filter((r) => filters.every((fn) => fn(r))),
                                error: null,
                            }),
                        };
                        return chain;
                    },
                };
            },
        });

        // 1st softDeleteAsset marks deleted_at and returns row
        const trashed = await repo.softDeleteAsset({ assetId: "wf-1", userId: "user-1" });
        assert.equal(trashed?.asset_id, "wf-1");
        assert.equal(trashed?.workflow_id, "wf-1");
        assert.ok(trashed?.deleted_at);

        // 2nd softDeleteAsset on already-trashed asset returns null (idempotent, preserves deleted_at)
        const already = await repo.softDeleteAsset({ workflowId: "wf-1", userId: "user-1" });
        assert.equal(already, null);

        // findTrashedAssetIds scopes by userId
        const ids = await repo.findTrashedAssetIds({ assetIds: ["wf-1", "wf-2"], userId: "user-1" });
        assert.deepEqual(ids, ["wf-1"]);

        // Cross-tenant restore returns null
        const crossRestore = await repo.restoreAsset({ assetId: "wf-1", userId: "user-2" });
        assert.equal(crossRestore, null);

        // Owner restore clears deleted_at and returns row; 2nd restore returns null
        const okRestore = await repo.restoreAsset({ workflowId: "wf-1", userId: "user-1" });
        assert.equal(okRestore?.asset_id, "wf-1");
        const missingRestore = await repo.restoreAsset({ assetId: "wf-1", userId: "user-1" });
        assert.equal(missingRestore, null);
    });

    it("TrashService constructor throws when any required dependency is missing", () => {
        const fakeDb = { assets: {} };
        const fakeWf = { authService: {} };
        const fakeEl = {};
        const fakeCh = {};

        assert.throws(
            () => new TrashService({ assetService: fakeWf, elementService: fakeEl, characterService: fakeCh }),
            /TrashService requires db\.assets/
        );
        assert.throws(
            () => new TrashService({ db: {}, assetService: fakeWf, elementService: fakeEl, characterService: fakeCh }),
            /TrashService requires db\.assets/
        );
        assert.throws(
            () => new TrashService({ db: fakeDb, elementService: fakeEl, characterService: fakeCh }),
            /TrashService requires assetService/
        );
        assert.throws(
            () => new TrashService({ db: fakeDb, assetService: fakeWf, characterService: fakeCh }),
            /TrashService requires elementService/
        );
        assert.throws(
            () => new TrashService({ db: fakeDb, assetService: fakeWf, elementService: fakeEl }),
            /TrashService requires characterService/
        );
    });

    it("TrashService.requestDelete enforces ownership (404 on cross-tenant), moves to trash on 1st call, and dispatches to canonical owner on 2nd call", async () => {
        const trashRows = new Map();
        const permanentCalls = [];

        const mockWorkflows = new Map([
            ["wf-gen-1", { id: "wf-gen-1", project_id: "proj-u1", user_id: "user-1", workflow_type: "GENERATION" }],
            ["wf-elem-1", { id: "wf-elem-1", project_id: "proj-u1", user_id: "user-1", workflow_type: "ELEMENT_SHEET" }],
            ["wf-char-1", { id: "wf-char-1", project_id: "proj-u1", user_id: "user-1", workflow_type: "CHARACTER" }],
        ]);
        const mockElements = new Map([
            ["elem-1", { id: "elem-1", workflow_id: "wf-elem-1", user_id: "user-1", project_id: "proj-u1", name: "Ancient Relic" }],
            ["elem-orphan", { id: "elem-orphan", workflow_id: null, user_id: "user-1", project_id: "proj-u1", name: "Orphan Relic" }],
        ]);
        const mockCharacters = new Map([
            ["wf-char-1", { id: "wf-char-1", workflow_id: "wf-char-1", user_id: "user-1", project_id: "proj-u1", name: "Aria" }],
            ["char-orphan", { id: "char-orphan", workflow_id: null, user_id: "user-1", project_id: "proj-u1", name: "Orphan Hero" }],
        ]);

        const fakeDb = {
            trash: {
                insertIfAbsent: async ({ workflowId, userId, deletedBy = userId }) => {
                    if (trashRows.has(workflowId)) return null;
                    const row = {
                        id: `trash-${workflowId}`,
                        workflow_id: workflowId,
                        user_id: userId,
                        deleted_at: new Date().toISOString(),
                        deleted_by: deletedBy,
                    };
                    trashRows.set(workflowId, row);
                    return row;
                },
                listByUser: async (userId) =>
                    [...trashRows.values()].filter((r) => r.user_id === userId),
                deleteByWorkflowAndUser: async ({ workflowId, userId }) => {
                    const row = trashRows.get(workflowId);
                    if (!row || row.user_id !== userId) return false;
                    trashRows.delete(workflowId);
                    return true;
                },
            },
            assets: {
                findById: async (id) => mockWorkflows.get(id) || null,
            },
            elements: {
                resolveRecord: async (id) =>
                    mockElements.get(id) ||
                    [...mockElements.values()].find((e) => e.workflow_id === id) ||
                    null,
                findById: async (id) => mockElements.get(id) || null,
                findByWorkflowId: async (wfId) =>
                    [...mockElements.values()].find((e) => e.workflow_id === wfId) || null,
            },
            characters: {
                findByCharacterId: async (id) =>
                    mockCharacters.get(id) ||
                    [...mockCharacters.values()].find((c) => c.workflow_id === id) ||
                    null,
                findById: async (id) => mockCharacters.get(id) || null,
            },
            projects: {
                findByUser: async (uid, pid) => (uid === "user-1" && pid === "proj-u1" ? [{ id: "proj-u1", user_id: "user-1" }] : []),
            },
        };

        let shouldFailPermanentDelete = false;
        const trashService = new TrashService({
            db: fakeDb,
            assetService: {
                authService: {
                    verifyAssetOwnership: async (wfId, uid) => {
                        const wf = mockWorkflows.get(wfId);
                        return Boolean(wf && wf.user_id === uid);
                    },
                    verifyAssetOwnershipBulk: async (wfIds, uid) => {
                        const owned = wfIds.filter((id) => mockWorkflows.get(id)?.user_id === uid);
                        return owned.length === wfIds.length ? owned : null;
                    },
                },
                deleteAsset: async ({ assetId, workflowId, userId }) => {
                    const targetId = assetId || workflowId;
                    if (shouldFailPermanentDelete) {
                        throw new Error("Simulated permanent workflow delete failure");
                    }
                    permanentCalls.push({ service: "workflow", workflowId: targetId, userId });
                    trashRows.delete(targetId); // Simulates PostgreSQL ON DELETE CASCADE
                    return {
                        assetId: targetId,
                        workflowId: targetId,
                        unlinkedMediaCount: 1,
                        deletedOrphanCount: 1,
                        deletedMediaCount: 1,
                        storageFailures: [],
                    };
                },
            },
            elementService: {
                deleteElement: async (id, userId) => {
                    const elem = mockElements.get(id);
                    permanentCalls.push({ service: "element", id, userId });
                    if (elem?.workflow_id) trashRows.delete(elem.workflow_id);
                    return {
                        workflowId: elem?.workflow_id || id,
                        unlinkedMediaCount: elem?.workflow_id ? 2 : 0,
                        deletedOrphanCount: elem?.workflow_id ? 2 : 0,
                        deletedMediaCount: elem?.workflow_id ? 2 : 0,
                        storageFailures: [],
                    };
                },
            },
            characterService: {
                deleteCharacter: async ({ characterId, userId }) => {
                    const char = mockCharacters.get(characterId);
                    permanentCalls.push({ service: "character", characterId, userId });
                    if (char?.workflow_id) trashRows.delete(char.workflow_id);
                    return {
                        workflowId: char?.workflow_id || characterId,
                        unlinkedMediaCount: char?.workflow_id ? 3 : 0,
                        deletedOrphanCount: char?.workflow_id ? 3 : 0,
                        deletedMediaCount: char?.workflow_id ? 3 : 0,
                        storageFailures: [],
                    };
                },
            },
        });

        setDb(fakeDb);
        try {
            // 0. Unauthenticated element or character delete -> 401 before any trash insert
            await assert.rejects(
                () => trashService.requestDelete({ kind: "element", id: "elem-1", userId: null }),
                (err) => err.statusCode === 401
            );
            await assert.rejects(
                () => trashService.requestDelete({ kind: "character", id: "wf-char-1", userId: null }),
                (err) => err.statusCode === 401
            );

            // 1. Cross-tenant workflow, element, and character -> 404 before any trash insert
        await assert.rejects(
            () => trashService.requestDelete({ kind: "workflow", id: "wf-gen-1", userId: "attacker" }),
            (err) => err.statusCode === 404
        );
        await assert.rejects(
            () => trashService.requestDelete({ kind: "element", id: "elem-1", userId: "attacker" }),
            (err) => err.statusCode === 404
        );
        await assert.rejects(
            () => trashService.requestDelete({ kind: "character", id: "wf-char-1", userId: "attacker" }),
            (err) => err.statusCode === 404
        );
        assert.equal(trashRows.size, 0, "Cross-tenant requests must never insert into trash");

        // 2. First delete on workflow -> inserts into trash, 0 permanent deletes, returns trashed: true
        const wfFirst = await trashService.requestDelete({ kind: "workflow", id: "workflows/wf-gen-1", userId: "user-1" });
        assert.deepEqual(wfFirst, {
            assetId: "wf-gen-1",
            workflowId: "wf-gen-1",
            unlinkedMediaCount: 0,
            deletedOrphanCount: 0,
            deletedMediaCount: 0,
            storageFailures: [],
            trashed: true,
        });
        assert.equal(trashRows.has("wf-gen-1"), true);
        assert.equal(permanentCalls.length, 0);

        // 3. Second delete on workflow when permanent delete fails -> trash row stays intact
        shouldFailPermanentDelete = true;
        await assert.rejects(
            () => trashService.requestDelete({ kind: "workflow", id: "wf-gen-1", userId: "user-1" }),
            /Simulated permanent workflow delete failure/
        );
        assert.equal(trashRows.has("wf-gen-1"), true, "Trash row must remain intact if permanent delete throws");
        shouldFailPermanentDelete = false;

        // 4. Second delete on workflow -> permanent delete via assetService.deleteAsset, no trashed key
        const wfSecond = await trashService.requestDelete({ kind: "workflow", id: "wf-gen-1", userId: "user-1" });
        assert.deepEqual(wfSecond, {
            assetId: "wf-gen-1",
            workflowId: "wf-gen-1",
            unlinkedMediaCount: 1,
            deletedOrphanCount: 1,
            deletedMediaCount: 1,
            storageFailures: [],
        });
        assert.equal("trashed" in wfSecond, false);
        assert.equal(trashRows.has("wf-gen-1"), false);
        assert.deepEqual(permanentCalls[0], { service: "workflow", workflowId: "wf-gen-1", userId: "user-1" });

        // 5. Standalone Element deletes directly via elementService.deleteElement without touching public.trash
        const elemRes = await trashService.requestDelete({ kind: "element", id: "elem-1", userId: "user-1" });
        assert.equal("trashed" in elemRes, false);
        assert.equal(elemRes.deletedMediaCount, 2);
        assert.equal(trashRows.size, 0, "Element delete must never insert into public.trash");
        assert.deepEqual(permanentCalls[1], { service: "element", id: "elem-1", userId: "user-1" });

        // 6. Standalone Character deletes directly via characterService.deleteCharacter without touching public.trash
        const charRes = await trashService.requestDelete({ kind: "character", id: "wf-char-1", userId: "user-1" });
        assert.equal("trashed" in charRes, false);
        assert.equal(charRes.deletedMediaCount, 3);
        assert.equal(trashRows.size, 0, "Character delete must never insert into public.trash");
        assert.deepEqual(permanentCalls[2], { service: "character", characterId: "wf-char-1", userId: "user-1" });

        // 7. Standalone element (workflow_id = null) and character (workflow_id = null) also delete directly without touching trash
        const orphanElemRes = await trashService.requestDelete({ kind: "element", id: "elem-orphan", userId: "user-1" });
        assert.deepEqual(orphanElemRes, {
            workflowId: "elem-orphan",
            unlinkedMediaCount: 0,
            deletedOrphanCount: 0,
            deletedMediaCount: 0,
            storageFailures: [],
        });
        assert.equal("trashed" in orphanElemRes, false);
        assert.equal(trashRows.size, 0);

        const orphanCharRes = await trashService.requestDelete({ kind: "character", id: "char-orphan", userId: "user-1" });
        assert.deepEqual(orphanCharRes, {
            workflowId: "char-orphan",
            unlinkedMediaCount: 0,
            deletedOrphanCount: 0,
            deletedMediaCount: 0,
            storageFailures: [],
        });
        assert.equal("trashed" in orphanCharRes, false);
        assert.equal(trashRows.size, 0);

        // 8. permanentlyDeleteByWorkflowOwner delegates directly to workflowService.deleteWorkflow (no sidecar element/character lookups)
        permanentCalls.length = 0;
        const directWfOwnerRes = await trashService.permanentlyDeleteByWorkflowOwner({
            workflowId: "wf-elem-1",
            userId: "user-1",
        });
        assert.equal(directWfOwnerRes.workflowId, "wf-elem-1");
        assert.deepEqual(permanentCalls[0], { service: "workflow", workflowId: "wf-elem-1", userId: "user-1" });
        } finally {
            setDb(db);
        }
    });

    it("TrashService.requestDeleteMany verifies bulk ownership upfront and handles mixed trash/permanent batches", async () => {
        const trashSet = new Set(["wf-already-trashed"]);
        const mockWorkflows = new Map([
            ["wf-fresh", { id: "wf-fresh", user_id: "user-1" }],
            ["wf-already-trashed", { id: "wf-already-trashed", user_id: "user-1" }],
        ]);

        const trashService = new TrashService({
            db: {
                trash: {
                    insertIfAbsent: async ({ workflowId, userId }) => {
                        if (trashSet.has(workflowId)) return null;
                        trashSet.add(workflowId);
                        return { id: `t-${workflowId}`, workflow_id: workflowId, user_id: userId };
                    },
                },
                elements: { findByWorkflowId: async () => null },
                characters: { findByCharacterId: async () => null },
            },
            assetService: {
                authService: {
                    verifyAssetOwnership: async (id, uid) => mockWorkflows.get(id)?.user_id === uid,
                    verifyAssetOwnershipBulk: async (ids, uid) => {
                        const owned = ids.filter((id) => mockWorkflows.get(id)?.user_id === uid);
                        return owned.length === ids.length ? owned : null;
                    },
                },
                deleteAsset: async ({ assetId, workflowId }) => {
                    const targetId = assetId || workflowId;
                    trashSet.delete(targetId);
                    return {
                        assetId: targetId,
                        workflowId: targetId,
                        unlinkedMediaCount: 1,
                        deletedOrphanCount: 1,
                        deletedMediaCount: 1,
                        storageFailures: [],
                    };
                },
            },
            elementService: { deleteElement: async () => ({}) },
            characterService: { deleteCharacter: async () => ({}) },
        });

        // Empty ids -> 400
        await assert.rejects(
            () => trashService.requestDeleteMany({ ids: [], userId: "user-1" }),
            (err) => err.statusCode === 400
        );

        // One unowned id in batch -> 404 upfront before touching anything
        await assert.rejects(
            () => trashService.requestDeleteMany({ ids: ["wf-fresh", "wf-foreign"], userId: "user-1" }),
            (err) => err.statusCode === 404
        );
        assert.equal(trashSet.has("wf-fresh"), false, "All-or-nothing ownership failure must not trash any item");

        // Mixed batch: wf-fresh is moved to trash, wf-already-trashed is permanently deleted
        const batchRes = await trashService.requestDeleteMany({
            ids: ["workflows/wf-fresh", "wf-already-trashed"],
            userId: "user-1",
        });
        assert.deepEqual(batchRes.workflow_ids, ["wf-fresh", "wf-already-trashed"]);
        assert.equal(batchRes.count, 2);
        assert.equal(batchRes.trashed, true);
        assert.equal(batchRes.results[0].trashed, true);
        assert.equal("trashed" in batchRes.results[1], false);
    });

    it("TrashService.list and TrashService.restore enforce tenant isolation and return 404 when workflow is not in user's trash", async () => {
        const trashRows = new Map([
            [
                "wf-u1-1",
                {
                    workflow_id: "wf-u1-1",
                    user_id: "user-1",
                    display_name: "First",
                    workflow_type: "UPLOAD",
                    deleted_at: "2026-10-25T18:10:00.000Z",
                },
            ],
        ]);
        let workflowDeleteCalled = false;

        const trashService = new TrashService({
            db: {
                trash: {
                    listByUser: async (userId) =>
                        [...trashRows.values()]
                            .filter((r) => r.user_id === userId)
                            .map(({ workflow_id, display_name, workflow_type, deleted_at }) => ({
                                workflow_id,
                                display_name,
                                workflow_type,
                                deleted_at,
                            })),
                    deleteByWorkflowAndUser: async ({ workflowId, userId }) => {
                        const row = trashRows.get(workflowId);
                        if (!row || row.user_id !== userId) return false;
                        trashRows.delete(workflowId);
                        return true;
                    },
                },
            },
            assetService: {
                authService: {},
                deleteAsset: async () => {
                    workflowDeleteCalled = true;
                },
            },
            elementService: {},
            characterService: {},
        });

        // Cross-tenant restore -> 404 and leaves user-1's trash row untouched
        await assert.rejects(
            () => trashService.restore({ workflowId: "wf-u1-1", userId: "user-2" }),
            (err) => err.statusCode === 404 && err.errorCode === "NOT_FOUND"
        );
        assert.equal(trashRows.has("wf-u1-1"), true);

        // Owner restore -> deletes only trash row, returns { asset_id, workflow_id, restored: true }
        const restored = await trashService.restore({ workflowId: "workflows/wf-u1-1", userId: "user-1" });
        assert.deepEqual(restored, { asset_id: "wf-u1-1", workflow_id: "wf-u1-1", restored: true });
        assert.equal(trashRows.has("wf-u1-1"), false);
        assert.equal(workflowDeleteCalled, false);

        // Second restore (already restored / not in trash) -> 404
        await assert.rejects(
            () => trashService.restore({ workflowId: "wf-u1-1", userId: "user-1" }),
            (err) => err.statusCode === 404 && err.errorCode === "NOT_FOUND"
        );
    });

    it("TrashService.restoreAll restores all trashed workflows scoped by user and project", async () => {
        const trashRows = new Map([
            ["wf-1", { workflow_id: "wf-1", user_id: "user-1" }],
            ["wf-2", { workflow_id: "wf-2", user_id: "user-1" }],
            ["wf-foreign", { workflow_id: "wf-foreign", user_id: "user-2" }],
        ]);

        const trashService = new TrashService({
            db: {
                trash: {
                    deleteManyByUser: async ({ userId, workflowIds }) => {
                        const restored = [];
                        for (const [id, row] of trashRows.entries()) {
                            if (row.user_id === userId) {
                                if (!workflowIds || workflowIds.includes(id)) {
                                    restored.push(id);
                                    trashRows.delete(id);
                                }
                            }
                        }
                        return restored;
                    },
                },
                assets: {
                    findByProject: async (projectId, { partitioned } = {}) => {
                        if (projectId === "proj-1") {
                            return {
                                active: [],
                                trashed: [{ id: "wf-1" }, { id: "wf-2" }],
                            };
                        }
                        return { active: [], trashed: [] };
                    },
                },
            },
            assetService: {
                authService: {},
            },
            elementService: {},
            characterService: {},
        });

        // 1. Unauthenticated -> 401
        await assert.rejects(
            () => trashService.restoreAll({}),
            (err) => err.statusCode === 401 && err.errorCode === "UNAUTHORIZED"
        );

        // 2. Restore all workflows for user-1
        const result = await trashService.restoreAll({ userId: "user-1" });
        assert.equal(result.restored, true);
        assert.equal(result.count, 2);
        assert.deepEqual(result.workflow_ids.sort(), ["wf-1", "wf-2"]);

        // user-2 foreign trash row remains untouched
        assert.equal(trashRows.has("wf-foreign"), true);
        assert.equal(trashRows.has("wf-1"), false);
        assert.equal(trashRows.has("wf-2"), false);

        // 3. Called when trash is empty -> returns count 0
        const emptyResult = await trashService.restoreAll({ userId: "user-1" });
        assert.equal(emptyResult.restored, true);
        assert.equal(emptyResult.count, 0);
        assert.deepEqual(emptyResult.workflow_ids, []);
    });

    it("TrashService.requestDelete and requestDeleteMany default trash=true on 1st delete, permanently delete directly on 1st delete when trash=false, keep data in trash when trash is unknown, and return 404 on cross-tenant trash=false", async () => {
        const trashRows = new Map();
        const insertTrashCalls = [];
        const permanentCalls = [];

        const mockWorkflows = new Map([
            ["wf-default", { id: "wf-default", project_id: "proj-u1", user_id: "user-1", workflow_type: "GENERATION" }],
            ["wf-unknown-param", { id: "wf-unknown-param", project_id: "proj-u1", user_id: "user-1", workflow_type: "GENERATION" }],
            ["wf-direct-del", { id: "wf-direct-del", project_id: "proj-u1", user_id: "user-1", workflow_type: "GENERATION" }],
            ["wf-elem-direct", { id: "wf-elem-direct", project_id: "proj-u1", user_id: "user-1", workflow_type: "ELEMENT_SHEET" }],
            ["wf-char-direct", { id: "wf-char-direct", project_id: "proj-u1", user_id: "user-1", workflow_type: "CHARACTER" }],
            ["wf-batch-1", { id: "wf-batch-1", project_id: "proj-u1", user_id: "user-1", workflow_type: "GENERATION" }],
            ["wf-batch-2", { id: "wf-batch-2", project_id: "proj-u1", user_id: "user-1", workflow_type: "GENERATION" }],
        ]);
        const mockElements = new Map([
            ["elem-direct", { id: "elem-direct", workflow_id: "wf-elem-direct", user_id: "user-1", project_id: "proj-u1", name: "Direct Relic" }],
        ]);
        const mockCharacters = new Map([
            ["wf-char-direct", { id: "wf-char-direct", workflow_id: "wf-char-direct", user_id: "user-1", project_id: "proj-u1", name: "Direct Hero" }],
        ]);

        const fakeDb = {
            trash: {
                insertIfAbsent: async ({ workflowId, userId, deletedBy = userId }) => {
                    insertTrashCalls.push(workflowId);
                    if (trashRows.has(workflowId)) return null;
                    const row = {
                        id: `trash-${workflowId}`,
                        workflow_id: workflowId,
                        user_id: userId,
                        deleted_at: new Date().toISOString(),
                        deleted_by: deletedBy,
                    };
                    trashRows.set(workflowId, row);
                    return row;
                },
            },
            assets: {
                findById: async (id) => mockWorkflows.get(id) || null,
            },
            elements: {
                resolveRecord: async (id) =>
                    mockElements.get(id) ||
                    [...mockElements.values()].find((e) => e.workflow_id === id) ||
                    null,
                findById: async (id) => mockElements.get(id) || null,
                findByWorkflowId: async (wfId) =>
                    [...mockElements.values()].find((e) => e.workflow_id === wfId) || null,
            },
            characters: {
                findByCharacterId: async (id) =>
                    mockCharacters.get(id) ||
                    [...mockCharacters.values()].find((c) => c.workflow_id === id) ||
                    null,
                findById: async (id) => mockCharacters.get(id) || null,
            },
            projects: {
                findByUser: async (uid, pid) => (uid === "user-1" && pid === "proj-u1" ? [{ id: "proj-u1", user_id: "user-1" }] : []),
            },
        };

        const trashService = new TrashService({
            db: fakeDb,
            assetService: {
                authService: {
                    verifyAssetOwnership: async (wfId, uid) => mockWorkflows.get(wfId)?.user_id === uid,
                    verifyAssetOwnershipBulk: async (wfIds, uid) => {
                        const owned = wfIds.filter((id) => mockWorkflows.get(id)?.user_id === uid);
                        return owned.length === wfIds.length ? owned : null;
                    },
                },
                deleteAsset: async ({ assetId, workflowId, userId }) => {
                    const targetId = assetId || workflowId;
                    permanentCalls.push({ service: "workflow", workflowId: targetId, userId });
                    trashRows.delete(targetId);
                    return {
                        assetId: targetId,
                        workflowId: targetId,
                        unlinkedMediaCount: 1,
                        deletedOrphanCount: 1,
                        deletedMediaCount: 1,
                        storageFailures: [],
                    };
                },
            },
            elementService: {
                deleteElement: async (id, userId) => {
                    const elem = mockElements.get(id);
                    permanentCalls.push({ service: "element", id, userId });
                    if (elem?.workflow_id) trashRows.delete(elem.workflow_id);
                    return {
                        workflowId: elem?.workflow_id || id,
                        unlinkedMediaCount: 2,
                        deletedOrphanCount: 2,
                        deletedMediaCount: 2,
                        storageFailures: [],
                    };
                },
            },
            characterService: {
                deleteCharacter: async ({ characterId, userId }) => {
                    const char = mockCharacters.get(characterId);
                    permanentCalls.push({ service: "character", characterId, userId });
                    if (char?.workflow_id) trashRows.delete(char.workflow_id);
                    return {
                        workflowId: char?.workflow_id || characterId,
                        unlinkedMediaCount: 3,
                        deletedOrphanCount: 3,
                        deletedMediaCount: 3,
                        storageFailures: [],
                    };
                },
            },
        });

        setDb(fakeDb);
        try {
            // 1. Cross-tenant with trash: false -> 404 before any delete or trash write
            await assert.rejects(
                () => trashService.requestDelete({ kind: "workflow", id: "wf-direct-del", userId: "attacker", trash: false }),
                (err) => err.statusCode === 404
            );
            assert.equal(permanentCalls.length, 0);
            assert.equal(insertTrashCalls.length, 0);

            // 2. Omitted trash (default true) and unknown trash value -> move to trash (keep data)
            const defaultRes = await trashService.requestDelete({ kind: "workflow", id: "wf-default", userId: "user-1" });
            assert.equal(defaultRes.trashed, true);
            assert.equal(trashRows.has("wf-default"), true);

            const unknownRes = await trashService.requestDelete({ kind: "workflow", id: "wf-unknown-param", userId: "user-1", trash: "unexpected" });
            assert.equal(unknownRes.trashed, true);
            assert.equal(trashRows.has("wf-unknown-param"), true);
            assert.equal(permanentCalls.length, 0);

            // 3. Explicit trash: false on 1st delete -> skips insertIfAbsent and permanently deletes directly
            insertTrashCalls.length = 0;
            const directWfRes = await trashService.requestDelete({ kind: "workflow", id: "wf-direct-del", userId: "user-1", trash: false });
            assert.equal("trashed" in directWfRes, false);
            assert.equal(directWfRes.deletedMediaCount, 1);
            assert.equal(insertTrashCalls.length, 0, "trash=false must skip insertIfAbsent");
            assert.deepEqual(permanentCalls[0], { service: "workflow", workflowId: "wf-direct-del", userId: "user-1" });

            // 4. Explicit trash: "false" (query string form) on 1st delete for element and character -> direct permanent delete
            const directElemRes = await trashService.requestDelete({ kind: "element", id: "elem-direct", userId: "user-1", trash: "false" });
            assert.equal("trashed" in directElemRes, false);
            assert.equal(directElemRes.deletedMediaCount, 2);
            assert.equal(insertTrashCalls.length, 0);
            assert.deepEqual(permanentCalls[1], { service: "element", id: "elem-direct", userId: "user-1" });

            const directCharRes = await trashService.requestDelete({ kind: "character", id: "wf-char-direct", userId: "user-1", trash: false });
            assert.equal("trashed" in directCharRes, false);
            assert.equal(directCharRes.deletedMediaCount, 3);
            assert.equal(insertTrashCalls.length, 0);
            assert.deepEqual(permanentCalls[2], { service: "character", characterId: "wf-char-direct", userId: "user-1" });

            // 5. requestDeleteMany with trash: false -> permanently deletes batch on 1st delete without inserting into trash
            const batchDirectRes = await trashService.requestDeleteMany({
                ids: ["wf-batch-1", "wf-batch-2"],
                userId: "user-1",
                trash: false,
            });
            assert.deepEqual(batchDirectRes.workflow_ids, ["wf-batch-1", "wf-batch-2"]);
            assert.equal("trashed" in batchDirectRes, false);
            assert.equal(insertTrashCalls.length, 0);
            assert.equal(permanentCalls.length, 5);
        } finally {
            setDb(db);
        }
    });
});
}

// ─── Source: trashReaderFiltering.test.js ───
{
/**
 * Builds an in-memory Supabase table query simulator supporting:
 * select (with count/head), eq, in, not, is, or, ilike, order, range, limit, maybeSingle, single.
 */
function createTableClient(tables) {
    return {
        from(tableName) {
            const rows =
                tables[tableName] ||
                (tableName === "assets" ? tables.workflow : null) ||
                (tableName === "asset_media" ? tables.workflow_media : null) ||
                (tableName === "elements" ? tables.element : null) ||
                [];
            const filters = [];
            const orders = [];
            let rangeSpec = null;
            let limitCount = null;
            let countMode = false;
            let headMode = false;

            const applyFilters = () => {
                return rows.filter((row) =>
                    filters.every((fn) => fn(row))
                );
            };

            const execute = () => {
                let matched = applyFilters();
                const totalCount = matched.length;

                if (headMode && countMode) {
                    return { data: null, count: totalCount, error: null };
                }

                for (const { col, ascending } of orders) {
                    matched = [...matched].sort((a, b) => {
                        const va = a[col] ?? "";
                        const vb = b[col] ?? "";
                        if (va === vb) return 0;
                        return ascending ? (va > vb ? 1 : -1) : (va < vb ? 1 : -1);
                    });
                }

                if (rangeSpec) {
                    matched = matched.slice(rangeSpec.from, rangeSpec.to + 1);
                } else if (typeof limitCount === "number") {
                    matched = matched.slice(0, limitCount);
                }

                return {
                    data: matched,
                    count: countMode ? totalCount : undefined,
                    error: null,
                };
            };

            const builder = {
                select(_cols = "*", opts = {}) {
                    if (opts?.count) countMode = true;
                    if (opts?.head) headMode = true;
                    return builder;
                },
                eq(col, val) {
                    filters.push((row) => row[col] === val);
                    return builder;
                },
                in(col, vals) {
                    const set = new Set(vals || []);
                    filters.push((row) => set.has(row[col]));
                    return builder;
                },
                not(col, op, val) {
                    if (op === "is" && val === null) {
                        filters.push((row) => row[col] !== null && row[col] !== undefined);
                    } else if (op === "in") {
                        const parsed = Array.isArray(val)
                            ? val
                            : String(val || "")
                                  .replace(/^\(|\)$/g, "")
                                  .split(",")
                                  .map((s) => s.trim().replace(/^"|"$/g, ""))
                                  .filter(Boolean);
                        const excluded = new Set(parsed);
                        filters.push((row) => !excluded.has(row[col]));
                    }
                    return builder;
                },
                is(col, val) {
                    filters.push((row) => (val === null ? row[col] === null || row[col] === undefined : row[col] === val));
                    return builder;
                },
                ilike(col, val) {
                    const needle = String(val || "").toLowerCase();
                    filters.push((row) => String(row[col] || "").toLowerCase() === needle);
                    return builder;
                },
                or(expr) {
                    // Supports expressions used by repositories:
                    // - "project_id.eq.<pid>,workflow_id.in.(...)"
                    // - "id.eq.<id>,workflow_id.eq.<id>"
                    filters.push((row) => {
                        const parts = String(expr).split(",");
                        const pidMatch = expr.match(/project_id\.eq\.([^,]+)/);
                        const wfInMatch = expr.match(/workflow_id\.in\.\(([^)]*)\)/);
                        if (pidMatch || wfInMatch) {
                            const byPid = pidMatch ? row.project_id === pidMatch[1] : false;
                            const inIds = wfInMatch
                                ? wfInMatch[1].split(",").map((s) => s.trim()).filter(Boolean)
                                : [];
                            const byWf = inIds.includes(row.workflow_id);
                            return byPid || byWf;
                        }
                        return parts.some((part) => {
                            const eqMatch = part.match(/^([a-zA-Z0-9_]+)\.eq\.(.+)$/);
                            if (eqMatch) {
                                return row[eqMatch[1]] === eqMatch[2];
                            }
                            return false;
                        });
                    });
                    return builder;
                },
                order(col, { ascending = true } = {}) {
                    orders.push({ col, ascending });
                    return builder;
                },
                range(from, to) {
                    rangeSpec = { from, to };
                    return builder;
                },
                limit(n) {
                    limitCount = n;
                    return builder;
                },
                async maybeSingle() {
                    const res = execute();
                    return { data: res.data?.[0] || null, error: null };
                },
                async single() {
                    const res = execute();
                    if (!res.data?.length) {
                        return { data: null, error: { code: "PGRST116", message: "Not found" } };
                    }
                    return { data: res.data[0], error: null };
                },
                then(resolve, reject) {
                    try {
                        return Promise.resolve(execute()).then(resolve, reject);
                    } catch (err) {
                        return Promise.reject(err).then(resolve, reject);
                    }
                },
            };

            return builder;
        },
    };
}

describe("T2: Reader Filtering Excludes Trashed Workflows While Preserving By-ID and Auth Reads", () => {
    it("1. AssetRepository readers (findByProject, findByProjectsPaginated, findByIdInProjects, listProjectAssets) exclude trashed workflows", async () => {
        const mockClient = createTableClient({
            workflow: [
                {
                    id: "wf-active",
                    project_id: "proj-1",
                    user_id: "user-1",
                    folder_id: "folder-1",
                    display_name: "Active Workflow",
                    favorited: false,
                    workflow_type: "GENERATION",
                    create_time: "2026-10-25T12:00:00.000Z",
                },
                {
                    id: "wf-trashed",
                    project_id: "proj-1",
                    user_id: "user-1",
                    folder_id: "folder-1",
                    display_name: "Trashed Workflow",
                    favorited: true,
                    workflow_type: "GENERATION",
                    create_time: "2026-10-25T13:00:00.000Z",
                    deleted_at: "2026-10-25T14:00:00.000Z",
                },
            ],
            trash: [
                {
                    id: "trash-1",
                    asset_id: "wf-trashed",
                    user_id: "user-1",
                    deleted_at: "2026-10-25T14:00:00.000Z",
                },
            ],
        });

        const origSupabaseFrom = supabase.from;
        const origAdminFrom = supabaseAdmin.from;
        supabase.from = mockClient.from.bind(mockClient);
        supabaseAdmin.from = mockClient.from.bind(mockClient);

        try {
            const repo = new AssetRepository();

            const byProject = await repo.findByProject("proj-1");
            assert.deepEqual(
                byProject.map((w) => w.id),
                ["wf-active"],
                "findByProject must exclude wf-trashed"
            );

            const paginated = await repo.findByProjectsPaginated(["proj-1"], { limit: 10, offset: 0 });
            assert.equal(paginated.total, 1, "findByProjectsPaginated total count must exclude wf-trashed");
            assert.deepEqual(
                paginated.workflows.map((w) => w.id),
                ["wf-active"],
                "findByProjectsPaginated workflows page must exclude wf-trashed"
            );

            const trashedDetail = await repo.findByIdInProjects("wf-trashed", ["proj-1"]);
            assert.equal(trashedDetail, null, "findByIdInProjects must return null for trashed workflow");

            const activeDetail = await repo.findByIdInProjects("wf-active", ["proj-1"]);
            assert.equal(activeDetail?.id, "wf-active", "findByIdInProjects must return active workflow");

            const assets = await repo.listProjectAssets("proj-1", { folderIds: ["folder-1"] });
            assert.deepEqual(
                assets.map((w) => w.id),
                ["wf-active"],
                "listProjectAssets must exclude wf-trashed"
            );
        } finally {
            supabase.from = origSupabaseFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });

    it("2. ElementRepository readers (list/findByProject and findByName) query element.project_id directly without workflow or trash tables", async () => {
        const mockClient = createTableClient({
            element: [
                {
                    id: "elem-1",
                    project_id: "proj-1",
                    workflow_id: null,
                    name: "DragonSword",
                    create_time: "2026-10-25T14:00:00.000Z",
                },
                {
                    id: "elem-other-proj",
                    project_id: "proj-2",
                    workflow_id: null,
                    name: "OtherShield",
                    create_time: "2026-10-25T15:00:00.000Z",
                },
            ],
        });

        const origSupabaseFrom = supabase.from;
        const origAdminFrom = supabaseAdmin.from;
        supabase.from = mockClient.from.bind(mockClient);
        supabaseAdmin.from = mockClient.from.bind(mockClient);

        try {
            const repo = new ElementRepository();

            const listed = await repo.list({ projectId: "proj-1" });
            assert.deepEqual(
                listed.map((e) => e.id),
                ["elem-1"],
                "ElementRepository.list must query element.project_id directly"
            );

            const foundSameName = await repo.findByName("dragonsword", "proj-1");
            assert.equal(foundSameName?.id, "elem-1");

            const foundOtherProj = await repo.findByName("othershield", "proj-1");
            assert.equal(foundOtherProj, null);
        } finally {
            supabase.from = origSupabaseFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });

    it("3. CharacterRepository.findByProject and findByProjectOrWorkflowIds load standalone characters directly without trash table coupling", async () => {
        const mockClient = createTableClient({
            characters: [
                {
                    id: "char-1",
                    workflow_id: null,
                    project_id: "proj-1",
                    user_id: "user-1",
                    name: "Hero 1",
                },
                {
                    id: "char-2",
                    workflow_id: null,
                    project_id: "proj-2",
                    user_id: "user-1",
                    name: "Hero 2",
                },
            ],
        });

        const origSupabaseFrom = supabase.from;
        const origAdminFrom = supabaseAdmin.from;
        supabase.from = mockClient.from.bind(mockClient);
        supabaseAdmin.from = mockClient.from.bind(mockClient);

        try {
            const repo = new CharacterRepository();

            const byProject = await repo.findByProject("proj-1");
            assert.deepEqual(byProject.map((c) => c.id), ["char-1"]);

            const byProjectOrWorkflow = await repo.findByProjectOrWorkflowIds({ projectId: "proj-1" });
            assert.deepEqual(byProjectOrWorkflow.map((c) => c.id), ["char-1"]);
        } finally {
            supabase.from = origSupabaseFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });

    it("4. FolderRepository.countAssetsByFolder queries assets & excludes trashed assets while listIdsByFolderIds and countAssetsIn still include trashed assets", async () => {
        const assetRows = [
            { id: "wf-f1-active", project_id: "proj-1", folder_id: "folder-1", user_id: "user-1", deleted_at: null },
            { id: "wf-f1-trashed", project_id: "proj-1", folder_id: "folder-1", user_id: "user-1", deleted_at: "2026-10-25T14:00:00.000Z" },
            { id: "wf-f2-trashed", project_id: "proj-1", folder_id: "folder-2", user_id: "user-1", deleted_at: "2026-10-25T14:00:00.000Z" },
        ];
        const mockClient = createTableClient({
            assets: assetRows,
            workflow: assetRows,
            trash: [
                { id: "t-1", asset_id: "wf-f1-trashed", user_id: "user-1" },
                { id: "t-2", asset_id: "wf-f2-trashed", user_id: "user-1" },
            ],
        });

        const origSupabaseFrom = supabase.from;
        const origAdminFrom = supabaseAdmin.from;
        supabase.from = mockClient.from.bind(mockClient);
        supabaseAdmin.from = mockClient.from.bind(mockClient);

        try {
            const folderRepo = new FolderRepository(mockClient);
            const wfRepo = new AssetRepository();

            const badgeCounts = await folderRepo.countAssetsByFolder("proj-1", "user-1");
            assert.deepEqual(
                badgeCounts,
                { "folder-1": 1 },
                "countAssetsByFolder must exclude trashed workflows from UI folder badge counts"
            );

            const cascadeIds = await wfRepo.listIdsByFolderIds({
                folderIds: ["folder-1", "folder-2"],
                projectId: "proj-1",
                userId: "user-1",
            });
            assert.deepEqual(
                cascadeIds.sort(),
                ["wf-f1-active", "wf-f1-trashed", "wf-f2-trashed"].sort(),
                "WorkflowRepository.listIdsByFolderIds must still include trashed workflows for folder tree deletion"
            );

            const directCount = await folderRepo.countAssetsIn("folder-1", "user-1");
            assert.equal(
                directCount,
                2,
                "FolderRepository.countAssetsIn must still include trashed workflows"
            );
        } finally {
            supabase.from = origSupabaseFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });

    it("5. ProjectReadService.getProjectData excludes trashed container workflows & legacy sheet workflows while still returning standalone characters and elements even when all workflows are trashed", async () => {
        const tables = {
            project: [{ id: "proj-1", project_name: "Studio Project", user_id: "user-1" }],
            workflow: [
                {
                    id: "wf-active-gen",
                    project_id: "proj-1",
                    display_name: "Active Generation WF",
                    workflow_type: "GENERATION",
                    create_time: "2026-10-25T10:00:00.000Z",
                },
                {
                    id: "wf-trashed-gen",
                    project_id: "proj-1",
                    display_name: "Trashed Generation WF",
                    workflow_type: "GENERATION",
                    create_time: "2026-10-25T11:00:00.000Z",
                    deleted_at: "2026-10-25T14:00:00.000Z",
                },
                {
                    id: "wf-legacy-sheet",
                    project_id: "proj-1",
                    display_name: "Legacy Sheet WF",
                    workflow_type: "ELEMENT_SHEET",
                    create_time: "2026-10-25T12:00:00.000Z",
                },
            ],
            element: [
                { id: "el-standalone", project_id: "proj-1", user_id: "user-1", name: "StandaloneElem", is_favorited: false },
            ],
            characters: [
                {
                    id: "char-standalone",
                    project_id: "proj-1",
                    user_id: "user-1",
                    name: "StandaloneChar",
                },
            ],
            media: [],
            workflow_media: [],
            trash: [
                { id: "t-gen", asset_id: "wf-trashed-gen", user_id: "user-1" },
            ],
        };

        const mockClient = createTableClient(tables);
        const origSupabaseFrom = supabase.from;
        const origAdminFrom = supabaseAdmin.from;
        supabase.from = mockClient.from.bind(mockClient);
        supabaseAdmin.from = mockClient.from.bind(mockClient);

        try {
            const db = {
                projects: { findById: async (id) => tables.project.find((p) => p.id === id) || null },
                assets: new AssetRepository(),
                elements: {
                    findByProject: async (pid) => tables.element.filter((e) => e.project_id === pid),
                },
                characters: {
                    findByProject: async (pid) => tables.characters.filter((c) => c.project_id === pid),
                },
                characterMedia: { findByCharacterIds: async () => [] },
                elementMedia: { findByElementIds: async () => [] },
                media: { findByProjectAll: async () => [] },
                assetMedia: { findRelationsByAssetIds: async () => [] },
            };
            const service = new ProjectReadService({ db });

            // Case A: Active container workflow remains; trashed container and legacy sheet workflows excluded
            const partialResult = await service.getProjectData({ projectId: "proj-1", userId: "user-1" });
            assert.deepEqual(
                partialResult.workflows.map((w) => w.id),
                ["wf-active-gen"],
                "getProjectData must exclude trashed workflows and leftover sheet workflows"
            );
            assert.deepEqual(
                partialResult.trashedWorkflows.map((w) => w.id),
                ["wf-trashed-gen"]
            );
            assert.deepEqual(partialResult.elements.map((e) => e.id), ["el-standalone"]);
            assert.deepEqual(partialResult.characters.map((c) => c.id), ["char-standalone"]);

            // Case B: All container workflows trashed -> standalone characters and elements still load natively
            tables.workflow[0].deleted_at = "2026-10-25T15:00:00.000Z";
            const allTrashedResult = await service.getProjectData({ projectId: "proj-1", userId: "user-1" });
            assert.deepEqual(allTrashedResult.workflows, []);
            assert.deepEqual(allTrashedResult.elements.map((e) => e.id), ["el-standalone"]);
            assert.deepEqual(allTrashedResult.characters.map((c) => c.id), ["char-standalone"]);
        } finally {
            supabase.from = origSupabaseFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });

    it("6. By-ID readers and authorization checks still return trashed workflows, elements, and characters", async () => {
        const tables = {
            project: [{ id: "proj-1", user_id: "user-1" }],
            workflow: [
                {
                    id: "00000000-0000-4000-8000-000000000001",
                    project_id: "proj-1",
                    user_id: "user-1",
                    display_name: "Trashed WF",
                    workflow_type: "ELEMENT_SHEET",
                    project: { user_id: "user-1" },
                },
            ],
            element: [
                {
                    id: "00000000-0000-4000-8000-000000000002",
                    workflow_id: "00000000-0000-4000-8000-000000000001",
                    project_id: "proj-1",
                    user_id: "user-1",
                    name: "TrashedElem",
                },
            ],
            characters: [
                {
                    id: "00000000-0000-4000-8000-000000000001",
                    workflow_id: "00000000-0000-4000-8000-000000000001",
                    project_id: "proj-1",
                    user_id: "user-1",
                    name: "TrashedChar",
                },
            ],
            trash: [
                {
                    id: "trash-1",
                    workflow_id: "00000000-0000-4000-8000-000000000001",
                    user_id: "user-1",
                },
            ],
        };

        const mockClient = createTableClient(tables);
        const origSupabaseFrom = supabase.from;
        const origAdminFrom = supabaseAdmin.from;
        supabase.from = mockClient.from.bind(mockClient);
        supabaseAdmin.from = mockClient.from.bind(mockClient);

        const wfId = "00000000-0000-4000-8000-000000000001";
        const elemId = "00000000-0000-4000-8000-000000000002";

        const wfRepo = new AssetRepository();
        const elemRepo = new ElementRepository();
        const charRepo = new CharacterRepository();
        const fakeDb = {
            assets: wfRepo,
            elements: elemRepo,
            characters: charRepo,
            projects: {
                findByUser: async (uid, pid) =>
                    uid === "user-1" && pid === "proj-1" ? [{ id: "proj-1", user_id: "user-1" }] : [],
            },
        };
        setDb(fakeDb);

        try {
            assert.equal((await wfRepo.findById(wfId))?.id, wfId, "AssetRepository.findById must return trashed workflow");
            assert.equal((await elemRepo.findById(elemId))?.id, elemId, "ElementRepository.findById must return trashed element");
            assert.equal((await elemRepo.resolveRecord(elemId))?.id, elemId, "ElementRepository.resolveRecord must return trashed element");
            assert.equal((await charRepo.findByCharacterId(wfId))?.id, wfId, "CharacterRepository.findByCharacterId must return trashed character");

            const authService = new AssetAuthorizationService({ db: fakeDb });
            assert.equal(
                await authService.verifyAssetOwnership(wfId, "user-1"),
                true,
                "verifyAssetOwnership must still return true for trashed workflow"
            );

            assert.equal((await assertOwns("workflow", wfId, "user-1"))?.id, wfId, "assertOwns('workflow') must return trashed workflow");
            assert.equal((await assertOwns("element", elemId, "user-1"))?.id, elemId, "assertOwns('element') must return trashed element");
            assert.equal((await assertOwns("character", wfId, "user-1"))?.id, wfId, "assertOwns('character') must return trashed character");
        } finally {
            setDb(db);
            supabase.from = origSupabaseFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });
});
}

// ─── Source: trashRoutesBoundary.test.js ───
{
// @covers GET /v1/trash
// @covers POST /v1/trash/restore
// @covers POST /v1/trash/:asset_id/restore
// @covers DELETE /v1/trash
// @covers DELETE /v1/trash/:asset_id

describe("Trash /v1 Routes & TrashService v1 Boundary Tests", () => {
    let server;
    let baseUrl;
    let origGetUser;

    const USER_A = "user-A";
    const USER_B = "user-B";
    const PROJ_A1 = "00000000-0000-4000-8000-0000000000a1";
    const PROJ_A2 = "00000000-0000-4000-8000-0000000000a2";
    const PROJ_DEF = "00000000-0000-4000-8000-0000000000d1";
    const PROJ_B1 = "00000000-0000-4000-8000-0000000000b1";

    const ASSET_A1 = "10000000-0000-4000-8000-000000000001";
    const ASSET_A2 = "10000000-0000-4000-8000-000000000002";
    const ASSET_A3 = "10000000-0000-4000-8000-000000000003";
    const ASSET_A_ACTIVE = "10000000-0000-4000-8000-000000000004";
    const ASSET_B1 = "10000000-0000-4000-8000-0000000000b1";
    const ASSET_MISSING = "10000000-0000-4000-8000-000000000999";

    let projects;
    let assets;
    let mediaStatuses;
    let deletedIds;
    let lastListArgs;

    before(async () => {
        origGetUser = supabase.auth.getUser;
        supabase.auth.getUser = async (token) => {
            if (token === "token-user-A") return { data: { user: { id: USER_A } }, error: null };
            if (token === "token-user-B") return { data: { user: { id: USER_B } }, error: null };
            return { data: { user: null }, error: new Error("Invalid token") };
        };

        const app = express();
        app.use(express.json());
        app.use("/v1/trash", trashRouter);
        app.use(v1NotFoundHandler);
        app.use(v1ErrorHandler);

        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        supabase.auth.getUser = origGetUser;
        configureWorkspace({ trashService: containerTrashService });
        setDb(db);
        resetLimitersForTest();
        await Promise.allSettled([
            rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect()),
            redisConnection?.quit().catch(() => redisConnection?.disconnect()),
            workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect()),
        ]);
        if (server) {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    beforeEach(() => {
        resetLimitersForTest();
        deletedIds = [];
        lastListArgs = null;
        mediaStatuses = new Map();

        projects = [
            { id: PROJ_A1, user_id: USER_A, project_name: "A1", is_default: false },
            { id: PROJ_A2, user_id: USER_A, project_name: "A2", is_default: false },
            { id: PROJ_DEF, user_id: USER_A, project_name: "Default", is_default: true },
            { id: PROJ_B1, user_id: USER_B, project_name: "B1", is_default: false },
        ];

        assets = [
            { id: ASSET_A1, project_id: PROJ_A1, user_id: USER_A, display_name: "One", source_type: "generation", deleted_at: "2026-12-03T00:00:00.000Z", create_time: "2026-12-01T00:00:00.000Z" },
            { id: ASSET_A2, project_id: PROJ_A1, user_id: USER_A, display_name: "Two", source_type: "upload", deleted_at: "2026-12-02T00:00:00.000Z", create_time: "2026-12-01T01:00:00.000Z" },
            { id: ASSET_A3, project_id: PROJ_DEF, user_id: USER_A, display_name: "Three", source_type: "generation", deleted_at: "2026-12-01T00:00:00.000Z", create_time: "2026-12-01T02:00:00.000Z" },
            { id: ASSET_A_ACTIVE, project_id: PROJ_A1, user_id: USER_A, display_name: "Active", source_type: "generation", deleted_at: null, create_time: "2026-12-01T03:00:00.000Z" },
            { id: ASSET_B1, project_id: PROJ_B1, user_id: USER_B, display_name: "Foreign", source_type: "generation", deleted_at: "2026-12-03T00:00:00.000Z", create_time: "2026-12-01T04:00:00.000Z" },
        ];

        const fakeDb = {
            projects: {
                findOwnedProject: async (pid, uid) => projects.find((p) => p.id === pid && p.user_id === uid) || null,
                findByUser: async (uid, pid) => projects.filter((p) => p.user_id === uid && (!pid || p.id === pid)),
                ensureDefaultProject: async (uid) => projects.find((p) => p.user_id === uid && p.is_default === true) || null,
            },
            assets: {
                findById: async (id) => assets.find((a) => a.id === id) || null,
                findByProject: async (pid, { partitioned = false } = {}) => {
                    const rows = assets.filter((a) => a.project_id === pid);
                    if (!partitioned) return rows.filter((a) => !a.deleted_at);
                    return {
                        active: rows.filter((a) => !a.deleted_at),
                        trashed: rows.filter((a) => Boolean(a.deleted_at)),
                    };
                },
                restoreAsset: async ({ assetId, userId }) => {
                    const row = assets.find((a) => a.id === assetId && a.user_id === userId && a.deleted_at !== null);
                    if (!row) return null;
                    row.deleted_at = null;
                    return { ...row, asset_id: row.id };
                },
                restoreAssets: async ({ assetIds, userId }) => {
                    const restored = [];
                    for (const row of assets) {
                        if (row.user_id === userId && row.deleted_at !== null && (!assetIds || assetIds.includes(row.id))) {
                            row.deleted_at = null;
                            restored.push(row.id);
                        }
                    }
                    return restored;
                },
                findTrashedAssetIds: async ({ userId, assetIds = null }) =>
                    assets
                        .filter((a) => a.user_id === userId && a.deleted_at !== null && (!assetIds || assetIds.includes(a.id)))
                        .map((a) => a.id),
            },
            assetMedia: {
                findMediaStatusesByAssetIds: async (ids) =>
                    new Map(ids.map((id) => [id, mediaStatuses.get(id) || []])),
            },
        };

        const svc = new TrashService({
            db: fakeDb,
            assetService: {
                authService: {
                    verifyAssetOwnership: async (id, uid) => Boolean(assets.find((a) => a.id === id && a.user_id === uid)),
                    verifyAssetOwnershipBulk: async (ids, uid) => {
                        const owned = ids.filter((id) => assets.find((a) => a.id === id && a.user_id === uid));
                        return owned.length === ids.length ? owned : null;
                    },
                },
                listTrashedAssets: async ({ userId, projectId, limit, cursor }) => {
                    lastListArgs = { userId, projectId, limit, cursor };
                    let rows = assets
                        .filter((a) => a.user_id === userId && a.deleted_at !== null && (!projectId || a.project_id === projectId))
                        .sort((a, b) => b.deleted_at.localeCompare(a.deleted_at) || b.id.localeCompare(a.id));
                    const hasMore = rows.length > limit;
                    const page = hasMore ? rows.slice(0, limit) : rows;
                    const last = hasMore ? page[page.length - 1] : null;
                    return {
                        items: page.map((a) => ({
                            id: a.id,
                            project_id: a.project_id,
                            name: a.display_name,
                            deleted_at: a.deleted_at,
                        })),
                        meta: {
                            limit,
                            has_more: hasMore,
                            next_cursor: last ? encodeCursor({ v: 1, t: last.deleted_at, id: last.id }) : null,
                        },
                    };
                },
                getAsset: async ({ assetId, userId }) => {
                    const row = assets.find((a) => a.id === assetId && a.user_id === userId);
                    return row
                        ? { id: row.id, project_id: row.project_id, name: row.display_name, deleted_at: row.deleted_at, versions: [] }
                        : null;
                },
                deleteAsset: async ({ assetId }) => {
                    deletedIds.push(assetId);
                    assets = assets.filter((a) => a.id !== assetId);
                    return { assetId, deletedOrphanCount: 2, deletedMediaCount: 2, storageFailures: [] };
                },
            },
            elementService: { deleteElement: async () => ({}) },
            characterService: { deleteCharacter: async () => ({}) },
        });

        configureWorkspace({ trashService: svc });
        setDb(fakeDb);
    });

    afterEach(() => {
        configureWorkspace({ trashService: containerTrashService });
        setDb(db);
    });

    it("1. Authentication guard: unauthenticated GET/POST/DELETE /v1/trash returns 401", async () => {
        assert.equal((await fetch(`${baseUrl}/v1/trash`)).status, 401);
        assert.equal((await fetch(`${baseUrl}/v1/trash/restore`, { method: "POST" })).status, 401);
        assert.equal((await fetch(`${baseUrl}/v1/trash/${ASSET_A1}/restore`, { method: "POST" })).status, 401);
        assert.equal((await fetch(`${baseUrl}/v1/trash`, { method: "DELETE" })).status, 401);
        assert.equal((await fetch(`${baseUrl}/v1/trash/${ASSET_A1}`, { method: "DELETE" })).status, 401);
    });

    it("2. GET /v1/trash resolves default/UUID/omitted project_id, rejects foreign 404, and delegates pagination", async () => {
        const rAll = await fetch(`${baseUrl}/v1/trash?limit=2`, {
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rAll.status, 200);
        const bAll = await rAll.json();
        assert.equal(lastListArgs.projectId, null);
        assert.equal(bAll.data.length, 2);
        assert.equal(bAll.meta.has_more, true);
        assert.ok(bAll.meta.next_cursor);

        const rDef = await fetch(`${baseUrl}/v1/trash?project_id=default`, {
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rDef.status, 200);
        assert.equal(lastListArgs.projectId, PROJ_DEF);
        assert.deepEqual((await rDef.json()).data.map((a) => a.id), [ASSET_A3]);

        const rForeign = await fetch(`${baseUrl}/v1/trash?project_id=${PROJ_B1}`, {
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rForeign.status, 404);
    });

    it("3. POST /v1/trash/:asset_id/restore returns restored Asset DTO, 400 asset_not_in_trash if active, 404 if foreign/missing", async () => {
        const rOk = await fetch(`${baseUrl}/v1/trash/${ASSET_A1}/restore`, {
            method: "POST",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rOk.status, 200);
        const bOk = await rOk.json();
        assert.equal(bOk.data.id, ASSET_A1);
        assert.equal(bOk.data.deleted_at, null);

        // Second restore -> active -> 400 asset_not_in_trash
        const rActive = await fetch(`${baseUrl}/v1/trash/${ASSET_A1}/restore`, {
            method: "POST",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rActive.status, 400);
        assert.equal((await rActive.json()).error.code, "asset_not_in_trash");

        // Foreign -> 404
        const rForeign = await fetch(`${baseUrl}/v1/trash/${ASSET_B1}/restore`, {
            method: "POST",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rForeign.status, 404);

        // Missing -> 404
        const rMissing = await fetch(`${baseUrl}/v1/trash/${ASSET_MISSING}/restore`, {
            method: "POST",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rMissing.status, 404);
    });

    it("4. POST /v1/trash/restore enforces strict XOR and restores selected or all (optionally scoped by project_id)", async () => {
        // Neither -> 400
        const rEmpty = await fetch(`${baseUrl}/v1/trash/restore`, {
            method: "POST",
            headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
            body: JSON.stringify({}),
        });
        assert.equal(rEmpty.status, 400);

        // Both -> 400
        const rBoth = await fetch(`${baseUrl}/v1/trash/restore`, {
            method: "POST",
            headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
            body: JSON.stringify({ asset_ids: [ASSET_A1], all: true }),
        });
        assert.equal(rBoth.status, 400);

        // Selected
        const rSel = await fetch(`${baseUrl}/v1/trash/restore`, {
            method: "POST",
            headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
            body: JSON.stringify({ asset_ids: [ASSET_A1] }),
        });
        assert.equal(rSel.status, 200);
        assert.deepEqual(await rSel.json(), { data: { restored_count: 1, asset_ids: [ASSET_A1] } });

        // All scoped to default project
        const rAllDef = await fetch(`${baseUrl}/v1/trash/restore`, {
            method: "POST",
            headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
            body: JSON.stringify({ all: true, project_id: "default" }),
        });
        assert.equal(rAllDef.status, 200);
        assert.deepEqual(await rAllDef.json(), { data: { restored_count: 1, asset_ids: [ASSET_A3] } });
        // Foreign user B's trashed asset remains untouched
        assert.ok(assets.find((a) => a.id === ASSET_B1).deleted_at);
    });

    it("5. DELETE /v1/trash/:asset_id enforces 404 foreign, 400 asset_not_in_trash, 409 media_processing, and returns 200 receipt", async () => {
        const rForeign = await fetch(`${baseUrl}/v1/trash/${ASSET_B1}`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rForeign.status, 404);

        const rActive = await fetch(`${baseUrl}/v1/trash/${ASSET_A_ACTIVE}`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rActive.status, 400);
        assert.equal((await rActive.json()).error.code, "asset_not_in_trash");

        mediaStatuses.set(ASSET_A1, [{ id: "m-1", status: "processing", url: null }]);
        const rBusy = await fetch(`${baseUrl}/v1/trash/${ASSET_A1}`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rBusy.status, 409);
        assert.equal((await rBusy.json()).error.code, "media_processing");
        mediaStatuses.delete(ASSET_A1);

        const rOk = await fetch(`${baseUrl}/v1/trash/${ASSET_A1}`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(rOk.status, 200);
        assert.deepEqual(await rOk.json(), { data: { id: ASSET_A1, deleted: true, reaped_media_count: 2 } });
    });

    it("6. DELETE /v1/trash enforces strict XOR, <=100 limit, 400 asset_not_in_trash, and deletes selected or all; legacy routes 404", async () => {
        const rBoth = await fetch(`${baseUrl}/v1/trash`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
            body: JSON.stringify({ asset_ids: [ASSET_A1], all: true }),
        });
        assert.equal(rBoth.status, 400);

        const rActive = await fetch(`${baseUrl}/v1/trash`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
            body: JSON.stringify({ asset_ids: [ASSET_A_ACTIVE] }),
        });
        assert.equal(rActive.status, 400);
        assert.equal((await rActive.json()).error.code, "asset_not_in_trash");

        const rSel = await fetch(`${baseUrl}/v1/trash`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
            body: JSON.stringify({ asset_ids: [ASSET_A1] }),
        });
        assert.equal(rSel.status, 200);
        assert.deepEqual(await rSel.json(), {
            data: { deleted_count: 1, asset_ids: [ASSET_A1], reaped_media_count: 2 },
        });

        const rAll = await fetch(`${baseUrl}/v1/trash`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
            body: JSON.stringify({ all: true }),
        });
        assert.equal(rAll.status, 200);
        const bAll = await rAll.json();
        assert.equal(bAll.data.deleted_count, 2);
        assert.equal(bAll.data.reaped_media_count, 4);

        // Retired legacy routes
        assert.equal(
            (await fetch(`${baseUrl}/v1/trash/delete`, { method: "POST", headers: { Authorization: "Bearer token-user-A" } })).status,
            404
        );
        assert.equal(
            (await fetch(`${baseUrl}/v1/trash/restore-all`, { method: "POST", headers: { Authorization: "Bearer token-user-A" } })).status,
            404
        );
    });
});
}

// ─── Source: workflowTrashDeleteRoutesBoundary.test.js ───
{
// @covers DELETE /v1/assets/:id
// @covers DELETE /v1/trash
// @covers DELETE /v1/elements/:id
// @covers DELETE /v1/characters/:id

describe("Asset, Element & Character /v1 Delete Routes Boundary Tests (T3)", () => {
    let server;
    let baseUrl;
    let origGetUser;

    const ASSET_STD_A = "30000000-0000-4000-8000-000000000001";
    const ASSET_STD_A2 = "30000000-0000-4000-8000-000000000002";
    const ASSET_STD_B = "30000000-0000-4000-8000-0000000000b1";

    let mockProjects;
    let mockWorkflows;
    let mockElements;
    let mockCharacters;
    let mockTrash;

    let originalDbProjects;
    let originalDbWorkflows;
    let originalDbAssetMedia;
    let originalDbElements;
    let originalDbElementMedia;
    let originalDbCharacters;
    let originalDbCharacterMedia;
    let originalReleaseWorkflowMedia;

    let callOrder;
    let releaseWorkflowMediaCalls;
    let failDeleteWorkflowForId;

    before(async () => {
        origGetUser = supabase.auth.getUser;
        supabase.auth.getUser = async (token) => {
            if (token === "token-user-A") return { data: { user: { id: "user-A" } }, error: null };
            if (token === "token-user-B") return { data: { user: { id: "user-B" } }, error: null };
            return { data: { user: null }, error: new Error("Invalid token") };
        };

        const app = express();
        app.use(express.json());
        app.use("/v1/assets", assetsRouter);
        app.use("/v1/elements", elementsRouter);
        app.use("/v1/characters", charactersRouter);
        app.use("/v1/trash", trashRouter);
        app.use(v1NotFoundHandler);
        app.use(v1ErrorHandler);

        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
    });

    after(async () => {
        supabase.auth.getUser = origGetUser;
        await Promise.allSettled([
            rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect()),
            redisConnection?.quit().catch(() => redisConnection?.disconnect()),
            workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect()),
        ]);
        if (server) {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    beforeEach(() => {
        callOrder = [];
        releaseWorkflowMediaCalls = [];
        failDeleteWorkflowForId = null;

        mockProjects = [
            { id: "proj-user-A", user_id: "user-A" },
            { id: "proj-user-B", user_id: "user-B" },
        ];

        mockWorkflows = [
            { id: ASSET_STD_A, project_id: "proj-user-A", user_id: "user-A", display_name: "Standard WF A", workflow_type: "IMAGE", deleted_at: null },
            { id: ASSET_STD_A2, project_id: "proj-user-A", user_id: "user-A", display_name: "Standard WF A 2", workflow_type: "VIDEO", deleted_at: null },
            { id: ASSET_STD_B, project_id: "proj-user-B", user_id: "user-B", display_name: "Standard WF B", workflow_type: "IMAGE", deleted_at: null },
        ];

        mockElements = [
            {
                id: "elem-user-A",
                project_id: "proj-user-A",
                user_id: "user-A",
                name: "Sword A",
            },
            {
                id: "elem-orphan-A",
                workflow_id: null,
                project_id: "proj-user-A",
                user_id: "user-A",
                name: "Orphan Sword A",
            },
        ];

        mockCharacters = [
            {
                id: "char-user-A",
                project_id: "proj-user-A",
                user_id: "user-A",
                name: "Hero A",
            },
            {
                id: "char-orphan-A",
                workflow_id: null,
                project_id: "proj-user-A",
                user_id: "user-A",
                name: "Orphan Hero A",
            },
        ];

        mockTrash = [];

        originalDbProjects = { ...db.projects };
        originalDbWorkflows = { ...db.assets };
        originalDbAssetMedia = { ...db.assetMedia };
        originalDbElements = { ...db.elements };
        originalDbElementMedia = { ...db.elementMedia };
        originalDbCharacters = { ...db.characters };
        originalDbCharacterMedia = { ...db.characterMedia };
        originalReleaseWorkflowMedia = assetService.mediaService.releaseAssetMedia;

        db.projects.findByUser = async (userId, projectId = null) =>
            mockProjects.filter((p) => p.user_id === userId && (!projectId || p.id === projectId));
        db.projects.findById = async (id) => mockProjects.find((p) => p.id === id) || null;

        db.assets.findById = async (id) => mockWorkflows.find((w) => w.id === id) || null;
        db.assets.updateFields = async (id, fields) => {
            const wf = mockWorkflows.find((w) => w.id === id);
            if (wf) Object.assign(wf, fields);
            return wf || null;
        };
        db.assets.deleteById = async (id) => {
            if (failDeleteWorkflowForId === id) {
                throw new Error("Simulated workflow delete failure");
            }
            callOrder.push(`deleteWorkflowRow:${id}`);
            const idx = mockWorkflows.findIndex((w) => w.id === id);
            if (idx !== -1) mockWorkflows.splice(idx, 1);
            for (let i = mockTrash.length - 1; i >= 0; i--) {
                if (mockTrash[i].workflow_id === id) {
                    mockTrash.splice(i, 1);
                }
            }
            return true;
        };
        db.assets.findOwnershipByIds = async (ids) =>
            mockWorkflows
                .filter((w) => ids.includes(w.id))
                .map((w) => {
                    const proj = mockProjects.find((p) => p.id === w.project_id);
                    return {
                        id: w.id,
                        project: proj ? { user_id: proj.user_id } : null,
                    };
                });
        db.assets.findOwnershipById = async (id) => {
            const rows = await db.assets.findOwnershipByIds([id]);
            return rows[0] || null;
        };
        db.assets.findTrashedAssetIds = async ({ userId, assetIds = null }) =>
            mockWorkflows
                .filter((w) => w.user_id === userId && Boolean(w.deleted_at) && (!assetIds || assetIds.includes(w.id)))
                .map((w) => w.id);

        db.assetMedia.findMediaStatusesByAssetIds = async (ids) =>
            new Map(ids.map((id) => [id, [{ id: `m-${id}`, status: "success", url: `https://cdn.test/${id}.png` }]]));

        db.elements.resolveRecord = async (id) =>
            mockElements.find((e) => e.id === id) || null;
        db.elements.findById = async (id) => mockElements.find((e) => e.id === id) || null;
        db.elements.deleteById = async (id) => {
            callOrder.push(`deleteElementRow:${id}`);
            const idx = mockElements.findIndex((e) => e.id === id);
            if (idx !== -1) mockElements.splice(idx, 1);
            return true;
        };
        db.elementMedia.findByElement = async () => [];
        db.elementMedia.unlinkAndReapOrphan = async () => ({ unlinked: false, is_orphan: false, storage_url: null });

        db.characters.findByCharacterId = async (id) =>
            mockCharacters.find((c) => c.id === id) || null;
        db.characters.findById = async (id) => mockCharacters.find((c) => c.id === id) || null;
        db.characters.deleteById = async (id) => {
            callOrder.push(`deleteCharacterRow:${id}`);
            const idx = mockCharacters.findIndex((c) => c.id === id);
            if (idx !== -1) mockCharacters.splice(idx, 1);
            return true;
        };
        db.characterMedia.findByCharacter = async () => [];
        db.characterMedia.unlinkAndReapOrphan = async () => ({ unlinked: false, is_orphan: false, storage_url: null });

        db.assets.softDeleteAsset = async ({ assetId, workflowId, userId }) => {
            const targetId = assetId || workflowId;
            const existing = mockTrash.find((t) => t.workflow_id === targetId);
            if (existing) {
                return null;
            }
            const deletedAt = new Date().toISOString();
            const wf = mockWorkflows.find((w) => w.id === targetId);
            if (wf) wf.deleted_at = deletedAt;
            const row = {
                id: targetId,
                asset_id: targetId,
                workflow_id: targetId,
                user_id: userId,
                deleted_at: deletedAt,
            };
            mockTrash.push(row);
            callOrder.push(`insertTrash:${targetId}`);
            return row;
        };

        assetService.mediaService.releaseAssetMedia = async ({ assetId, workflowId }) => {
            const targetId = assetId || workflowId;
            releaseWorkflowMediaCalls.push(targetId);
            callOrder.push(`releaseWorkflowMedia:${targetId}`);
            return {
                unlinkedMediaIds: [`media-${targetId}`],
                deletedOrphanIds: [`media-${targetId}`],
            };
        };
    });

    afterEach(() => {
        Object.assign(db.projects, originalDbProjects);
        Object.assign(db.assets, originalDbWorkflows);
        Object.assign(db.assetMedia, originalDbAssetMedia);
        Object.assign(db.elements, originalDbElements);
        Object.assign(db.elementMedia, originalDbElementMedia);
        Object.assign(db.characters, originalDbCharacters);
        Object.assign(db.characterMedia, originalDbCharacterMedia);
        assetService.mediaService.releaseAssetMedia = originalReleaseWorkflowMedia;
    });

    it("1 & 2 & 3. DELETE /v1/assets/:id moves to Trash by default, permanently deletes with ?permanent=true (preserving state on DB failure), and returns 404 after deletion", async () => {
        // 1st call -> soft-delete to Trash
        const res1 = await fetch(`${baseUrl}/v1/assets/${ASSET_STD_A}`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(res1.status, 200);
        const body1 = await res1.json();
        assert.equal(body1.data?.id, ASSET_STD_A);
        assert.equal(body1.data?.trashed, true);
        assert.ok(body1.data?.deleted_at);
        assert.equal(mockTrash.length, 1);
        assert.equal(mockTrash[0].workflow_id, ASSET_STD_A);
        assert.equal(mockTrash[0].user_id, "user-A");
        assert.equal(mockWorkflows.some((w) => w.id === ASSET_STD_A), true, "asset row must stay untouched on soft-delete");
        assert.equal(releaseWorkflowMediaCalls.length, 0, "media must not be unlinked or reaped on soft-delete");

        // Simulate failure on permanent delete -> trash state and asset row stay intact
        failDeleteWorkflowForId = ASSET_STD_A;
        const resFail = await fetch(`${baseUrl}/v1/assets/${ASSET_STD_A}?permanent=true`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(resFail.status, 500);
        assert.equal(mockTrash.some((t) => t.workflow_id === ASSET_STD_A), true, "trash row must stay when permanent delete fails");
        assert.equal(mockWorkflows.some((w) => w.id === ASSET_STD_A), true, "asset row must stay when permanent delete fails");
        failDeleteWorkflowForId = null;

        // Permanent delete -> removes asset row and reaps orphan media
        const res2 = await fetch(`${baseUrl}/v1/assets/${ASSET_STD_A}?permanent=true`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(res2.status, 200);
        const body2 = await res2.json();
        assert.deepEqual(body2, {
            data: {
                id: ASSET_STD_A,
                deleted: true,
                unlinked_media_count: 1,
                reaped_media_count: 1,
            },
        });
        assert.equal(mockWorkflows.some((w) => w.id === ASSET_STD_A), false, "asset row must be deleted");
        assert.equal(mockTrash.some((t) => t.workflow_id === ASSET_STD_A), false, "trash row must be removed");

        // 3rd call -> 404
        const res3 = await fetch(`${baseUrl}/v1/assets/${ASSET_STD_A}`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(res3.status, 404);
        const body3 = await res3.json();
        assert.equal(body3.error?.type, "not_found_error");
    });

    it("1 & 2. DELETE /v1/elements/:id deletes standalone element directly on 1st call without inserting into trash, and returns 404 on 2nd call", async () => {
        callOrder = [];
        const res1 = await fetch(`${baseUrl}/v1/elements/elem-user-A`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(res1.status, 200);
        const body1 = await res1.json();
        assert.deepEqual(body1, {
            data: {
                id: "elem-user-A",
                deleted: true,
                unlinked_media_count: 0,
                reaped_media_count: 0,
            },
        });
        assert.equal(mockTrash.length, 0, "Element delete must never insert into trash");
        assert.equal(mockElements.some((e) => e.id === "elem-user-A"), false);

        // 2nd call -> 404
        const res2 = await fetch(`${baseUrl}/v1/elements/elem-user-A`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(res2.status, 404);
    });

    it("1 & 2. DELETE /v1/characters/:id deletes standalone character directly on 1st call without inserting into trash, and returns 404 on 2nd call", async () => {
        callOrder = [];
        const res1 = await fetch(`${baseUrl}/v1/characters/char-user-A`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(res1.status, 200);
        const body1 = await res1.json();
        assert.deepEqual(body1, {
            data: {
                id: "char-user-A",
                deleted: true,
                unlinked_media_count: 0,
                reaped_media_count: 0,
            },
        });
        assert.equal(mockTrash.length, 0, "Character delete must never insert into trash");
        assert.equal(mockCharacters.some((c) => c.id === "char-user-A"), false);

        // 2nd call -> 404
        const res2 = await fetch(`${baseUrl}/v1/characters/char-user-A`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(res2.status, 404);
    });

    it("4. Cross-tenant delete returns 404 (never 403) across all /v1 delete endpoints for both active and already-trashed items without mutating state", async () => {
        // Pre-trash ASSET_STD_A2 as user-A
        await db.assets.softDeleteAsset({ assetId: ASSET_STD_A2, userId: "user-A" });
        callOrder = [];

        // User B on User A's active asset
        const wfRes = await fetch(`${baseUrl}/v1/assets/${ASSET_STD_A}`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-B" },
        });
        assert.equal(wfRes.status, 404);
        assert.equal((await wfRes.json()).error?.type, "not_found_error");

        // User B on User A's already-trashed asset
        const wfTrashedRes = await fetch(`${baseUrl}/v1/assets/${ASSET_STD_A2}?permanent=true`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-B" },
        });
        assert.equal(wfTrashedRes.status, 404);
        assert.equal((await wfTrashedRes.json()).error?.type, "not_found_error");

        // User B on User A's element
        const elemRes = await fetch(`${baseUrl}/v1/elements/elem-user-A`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-B" },
        });
        assert.equal(elemRes.status, 404);
        assert.equal((await elemRes.json()).error?.type, "not_found_error");

        // User B on User A's character
        const charRes = await fetch(`${baseUrl}/v1/characters/char-user-A`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-B" },
        });
        assert.equal(charRes.status, 404);
        assert.equal((await charRes.json()).error?.type, "not_found_error");

        assert.deepEqual(callOrder, [], "no trash insert or permanent delete calls may occur on cross-tenant 404");
        assert.equal(mockTrash.length, 1, "only the pre-existing trash row for ASSET_STD_A2 remains");
    });

    it("5. Bulk permanent trash delete (DELETE /v1/trash) rejects mixed-owner batches (404) & untrashed assets (400) upfront and deletes valid trashed batches", async () => {
        // Pre-trash ASSET_STD_A2
        await db.assets.softDeleteAsset({ assetId: ASSET_STD_A2, userId: "user-A" });

        // Mixed-owner batch [ASSET_STD_A2, ASSET_STD_B] -> fails upfront with 404 and touches nothing
        const crossRes = await fetch(`${baseUrl}/v1/trash`, {
            method: "DELETE",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer token-user-A",
            },
            body: JSON.stringify({ asset_ids: [ASSET_STD_A2, ASSET_STD_B] }),
        });
        assert.equal(crossRes.status, 404);
        assert.equal(mockWorkflows.some((w) => w.id === ASSET_STD_A2), true, "ASSET_STD_A2 must not be deleted on foreign batch failure");

        // Batch containing an active (untrashed) asset [ASSET_STD_A, ASSET_STD_A2] -> 400 asset_not_in_trash
        const activeRes = await fetch(`${baseUrl}/v1/trash`, {
            method: "DELETE",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer token-user-A",
            },
            body: JSON.stringify({ asset_ids: [ASSET_STD_A, ASSET_STD_A2] }),
        });
        assert.equal(activeRes.status, 400);
        assert.equal((await activeRes.json()).error?.code, "asset_not_in_trash");

        // Legitimate trashed batch [ASSET_STD_A2] -> 200 permanent delete
        const bulkRes = await fetch(`${baseUrl}/v1/trash`, {
            method: "DELETE",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer token-user-A",
            },
            body: JSON.stringify({ asset_ids: [ASSET_STD_A2] }),
        });
        assert.equal(bulkRes.status, 200);
        const bulkBody = await bulkRes.json();
        assert.deepEqual(bulkBody, {
            data: {
                deleted_count: 1,
                asset_ids: [ASSET_STD_A2],
                reaped_media_count: 1,
            },
        });
        assert.equal(mockWorkflows.some((w) => w.id === ASSET_STD_A2), false);
    });

    it("6. Orphan Element (workflow_id = null) and Orphan Character (workflow_id = null) permanently delete on first call without inserting into trash", async () => {
        callOrder = [];

        const elemRes = await fetch(`${baseUrl}/v1/elements/elem-orphan-A`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(elemRes.status, 200);
        const elemBody = await elemRes.json();
        assert.deepEqual(elemBody, {
            data: {
                id: "elem-orphan-A",
                deleted: true,
                unlinked_media_count: 0,
                reaped_media_count: 0,
            },
        });
        assert.equal(mockElements.some((e) => e.id === "elem-orphan-A"), false);

        const charRes = await fetch(`${baseUrl}/v1/characters/char-orphan-A`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(charRes.status, 200);
        const charBody = await charRes.json();
        assert.deepEqual(charBody, {
            data: {
                id: "char-orphan-A",
                deleted: true,
                unlinked_media_count: 0,
                reaped_media_count: 0,
            },
        });
        assert.equal(mockCharacters.some((c) => c.id === "char-orphan-A"), false);

        assert.equal(mockTrash.length, 0, "orphan deletes must never insert into trash");
        assert.equal(releaseWorkflowMediaCalls.length, 0, "orphan deletes must not invoke asset media release");
        assert.deepEqual(callOrder, [
            "deleteElementRow:elem-orphan-A",
            "deleteCharacterRow:char-orphan-A",
        ]);
    });

    it("7. Explicit ?permanent=true on first DELETE /v1/assets/:id bypasses trash and permanently deletes (and refuses cross-tenant with 404)", async () => {
        callOrder = [];

        // Cross-tenant with ?permanent=true -> 404 without mutating state
        const crossRes = await fetch(`${baseUrl}/v1/assets/${ASSET_STD_A}?permanent=true`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-B" },
        });
        assert.equal(crossRes.status, 404);
        assert.deepEqual(callOrder, []);

        // Owner permanent delete on 1st call -> skips trash
        const wfRes = await fetch(`${baseUrl}/v1/assets/${ASSET_STD_A}?permanent=true`, {
            method: "DELETE",
            headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(wfRes.status, 200);
        const wfBody = await wfRes.json();
        assert.deepEqual(wfBody, {
            data: {
                id: ASSET_STD_A,
                deleted: true,
                unlinked_media_count: 1,
                reaped_media_count: 1,
            },
        });
        assert.equal(mockTrash.length, 0, "permanent=true must not insert into trash");
        assert.equal(mockWorkflows.some((w) => w.id === ASSET_STD_A), false);
    });
});
}

// ─── Folder Deletion -> Trash & Restore-at-Root Integration ───
{
describe("Folder Deletion -> Idempotent Trash (assets.deleted_at), Unlink, and Restore at Project Root", () => {
    it("AssetRepository.softDeleteAssets bulk-updates deleted_at ONLY where deleted_at IS NULL and preserves existing deleted_at", async () => {
        const repo = new AssetRepository();
        const tableRows = [
            { id: "wf-already-trashed", user_id: "user-1", deleted_at: "2026-10-01T00:00:00.000Z" },
            { id: "wf-new-1", user_id: "user-1", deleted_at: null },
        ];
        const recordedUpdates = [];

        repo.client = () => ({
            from: (table) => {
                assert.equal(table, "assets");
                return {
                    update: (patch) => {
                        recordedUpdates.push(patch);
                        const filters = [];
                        const chain = {
                            in: (col, vals) => { filters.push((r) => vals.includes(r[col])); return chain; },
                            is: (col, val) => { filters.push((r) => (r[col] ?? null) === val); return chain; },
                            eq: (col, val) => { filters.push((r) => r[col] === val); return chain; },
                            select: async () => {
                                const updated = [];
                                for (const row of tableRows) {
                                    if (filters.every((fn) => fn(row))) {
                                        Object.assign(row, patch);
                                        updated.push({ ...row });
                                    }
                                }
                                return { data: updated, error: null };
                            },
                        };
                        return chain;
                    },
                };
            },
        });

        const empty = await repo.softDeleteAssets({ assetIds: [], userId: "user-1" });
        assert.deepEqual(empty, []);
        assert.equal(recordedUpdates.length, 0);

        const inserted = await repo.softDeleteAssets({
            assetIds: ["wf-already-trashed", "wf-new-1", "wf-new-1"],
            userId: "user-1",
        });

        assert.equal(inserted.length, 1);
        assert.equal(inserted[0].asset_id, "wf-new-1");
        assert.equal(inserted[0].workflow_id, "wf-new-1");
        assert.equal(
            tableRows.find((r) => r.id === "wf-already-trashed").deleted_at,
            "2026-10-01T00:00:00.000Z"
        );
    });

    it("Deleting a folder tree soft-deletes active assets, preserves already-trashed deleted_at, unlinks folder_id, deletes folders deepest-first, and restores cleanly to project root", async () => {
        const earlierDeletedAt = "2026-10-15T09:30:00.000Z";
        const foldersTable = [
            { id: "f-A", project_id: "proj-1", user_id: "user-1", parent_id: null, name: "Root A", position: 0 },
            { id: "f-B", project_id: "proj-1", user_id: "user-1", parent_id: "f-A", name: "Child B", position: 0 },
            { id: "f-C", project_id: "proj-1", user_id: "user-1", parent_id: "f-B", name: "Leaf C", position: 0 },
            { id: "f-keep", project_id: "proj-1", user_id: "user-1", parent_id: null, name: "Keep", position: 1 },
        ];
        const workflowsTable = [
            { id: "wf-media-A", project_id: "proj-1", folder_id: "f-A", user_id: "user-1", workflow_type: "GENERATION", deleted_at: null },
            { id: "wf-char-B", project_id: "proj-1", folder_id: "f-B", user_id: "user-1", workflow_type: "CHARACTER", deleted_at: null },
            { id: "wf-elem-C", project_id: "proj-1", folder_id: "f-C", user_id: "user-1", workflow_type: "ELEMENT_SHEET", deleted_at: null },
            { id: "wf-already-trashed", project_id: "proj-1", folder_id: "f-B", user_id: "user-1", workflow_type: "UPLOAD", deleted_at: earlierDeletedAt },
            { id: "wf-untouched", project_id: "proj-1", folder_id: "f-keep", user_id: "user-1", workflow_type: "GENERATION", deleted_at: null },
        ];
        const mediaTable = [
            { id: "m-1", project_id: "proj-1", url: "https://cdn.example/1.png" },
            { id: "m-2", project_id: "proj-1", url: "https://cdn.example/2.png" },
        ];
        const deletedFoldersOrder = [];

        const wfRepo = new AssetRepository();
        wfRepo.client = () => ({
            from: (table) => {
                assert.equal(table, "assets");
                return {
                    select: () => {
                        const filters = {};
                        const chain = {
                            eq: (col, val) => {
                                filters[col] = val;
                                return chain;
                            },
                            in: (col, vals) => {
                                filters[col] = vals;
                                return chain;
                            },
                            then: (resolve) => {
                                const rows = workflowsTable
                                    .filter((w) => {
                                        if (filters.project_id && w.project_id !== filters.project_id) return false;
                                        if (filters.folder_id && !filters.folder_id.includes(w.folder_id)) return false;
                                        if (filters.id && !filters.id.includes(w.id)) return false;
                                        return true;
                                    })
                                    .map((w) => ({
                                        ...w,
                                        project: { user_id: w.user_id },
                                    }));
                                resolve({ data: rows, error: null });
                            },
                        };
                        return chain;
                    },
                    update: (patch) => {
                        const filterFns = [];
                        const chain = {
                            eq: (col, val) => { filterFns.push((w) => w[col] === val); return chain; },
                            in: (col, vals) => { filterFns.push((w) => vals.includes(w[col])); return chain; },
                            is: (col, val) => { filterFns.push((w) => (w[col] ?? null) === val); return chain; },
                            not: (col, op, val) => {
                                if (op === "is" && val === null) filterFns.push((w) => w[col] !== null && w[col] !== undefined);
                                return chain;
                            },
                            select: () => {
                                const updated = [];
                                for (const w of workflowsTable) {
                                    if (filterFns.every((fn) => fn(w))) {
                                        Object.assign(w, patch);
                                        updated.push({ ...w });
                                    }
                                }
                                return {
                                    maybeSingle: async () => ({ data: updated[0] || null, error: null }),
                                    then: (resolve) => resolve({ data: updated, error: null }),
                                };
                            },
                        };
                        return chain;
                    },
                };
            },
        });

        const folderRepo = {
            findOwned: async (id, userId) => foldersTable.find((f) => f.id === id && f.user_id === userId) || null,
            listByProject: async (projectId, userId) =>
                foldersTable.filter((f) => f.project_id === projectId && f.user_id === userId),
            deleteOwned: async (id, userId) => {
                // Enforce workflow_folder_same_project_fk (NO ACTION) in test double!
                const stillReferencedByWorkflow = workflowsTable.some((w) => w.folder_id === id);
                if (stillReferencedByWorkflow) {
                    const fkErr = new Error("violates foreign key constraint workflow_folder_same_project_fk");
                    fkErr.code = "23503";
                    throw fkErr;
                }
                const stillReferencedByChild = foldersTable.some((f) => f.parent_id === id);
                if (stillReferencedByChild) {
                    const fkErr = new Error("violates foreign key constraint folders_parent_same_project_fk");
                    fkErr.code = "23503";
                    throw fkErr;
                }
                const idx = foldersTable.findIndex((f) => f.id === id && f.user_id === userId);
                if (idx === -1) return false;
                deletedFoldersOrder.push(id);
                foldersTable.splice(idx, 1);
                return true;
            },
        };

        const wfService = new AssetService({
            db: { assets: wfRepo, assetMedia: { findByMedia: async () => [] } },
            storageService: {},
            mediaUploadService: { discard: async () => ({}) },
        });
        let deleteAssetCalled = false;
        wfService.deleteAsset = async () => {
            deleteAssetCalled = true;
            throw new Error("deleteAsset must NOT be called during folder deletion");
        };

        const folderServiceInst = new FolderService({
            folderRepo,
            assetRepo: wfRepo,
            assetService: wfService,
        });

        const trashServiceInst = new TrashService({
            db: { assets: wfRepo },
            assetService: wfService,
            elementService: {},
            characterService: {},
        });

        // 1. Delete root folder f-A (tree: f-A -> f-B -> f-C)
        const removed = await folderServiceInst.remove({ folderId: "f-A", userId: "user-1" });
        assert.equal(removed, true);
        assert.equal(deleteAssetCalled, false, "Folder deletion must never permanently delete workflows");

        // Folders deleted deepest-first without hitting FK 23503; sibling folder kept
        assert.deepEqual(deletedFoldersOrder, ["f-C", "f-B", "f-A"]);
        assert.deepEqual(foldersTable.map((f) => f.id), ["f-keep"]);

        // All workflows in tree are soft-deleted, with already-trashed deleted_at preserved
        assert.deepEqual(
            workflowsTable.filter((w) => Boolean(w.deleted_at)).map((w) => w.id).sort(),
            ["wf-already-trashed", "wf-char-B", "wf-elem-C", "wf-media-A"]
        );
        assert.equal(
            workflowsTable.find((w) => w.id === "wf-already-trashed").deleted_at,
            earlierDeletedAt,
            "Already-trashed workflow must preserve its original deleted_at"
        );

        // All workflows in tree are preserved in assets table with folder_id = null; media untouched
        assert.equal(workflowsTable.length, 5);
        assert.equal(mediaTable.length, 2);
        for (const wfId of ["wf-media-A", "wf-char-B", "wf-elem-C", "wf-already-trashed"]) {
            assert.equal(
                workflowsTable.find((w) => w.id === wfId).folder_id,
                null,
                `${wfId} must be unlinked to project root (folder_id = null)`
            );
        }
        assert.equal(workflowsTable.find((w) => w.id === "wf-untouched").folder_id, "f-keep");

        // 2. Restore a trashed workflow whose original folder was deleted -> restores cleanly at project root
        const restoreRes = await trashServiceInst.restore({ workflowId: "wf-media-A", userId: "user-1" });
        assert.deepEqual(restoreRes, { asset_id: "wf-media-A", workflow_id: "wf-media-A", restored: true });
        assert.equal(workflowsTable.find((w) => w.id === "wf-media-A").deleted_at, null);
        assert.equal(workflowsTable.find((w) => w.id === "wf-media-A").folder_id, null);
        assert.equal(foldersTable.some((f) => f.id === "f-A"), false, "Restoring must not recreate deleted folder");
    });
});
}

// ─── Source: explicitIntentBulkDelete.test.js ───
{
describe("ADR-0002: Explicit-Intent Bulk Delete (POST /api/workspace/bulk-delete & POST /api/trash/delete)", () => {
    it("AssetRepository.findTrashedAssetIds enforces userId scoping and filters deleted_at IS NOT NULL", async () => {
        const repo = new AssetRepository();
        const rows = [
            { id: "wf-1", user_id: "user-1", deleted_at: "2026-10-25T10:00:00Z" },
            { id: "wf-2", user_id: "user-1", deleted_at: "2026-10-25T11:00:00Z" },
            { id: "wf-active", user_id: "user-1", deleted_at: null },
            { id: "wf-3", user_id: "user-2", deleted_at: "2026-10-25T12:00:00Z" },
        ];

        repo.client = () => ({
            from: (table) => {
                assert.equal(table, "assets");
                const filters = [];
                const chain = {
                    select: () => chain,
                    eq: (col, val) => { filters.push((r) => r[col] === val); return chain; },
                    in: (col, vals) => { filters.push((r) => vals.includes(r[col])); return chain; },
                    not: (col, op, val) => {
                        if (op === "is" && val === null) filters.push((r) => r[col] !== null && r[col] !== undefined);
                        return chain;
                    },
                    then: (resolve) => {
                        const matched = rows.filter((r) => filters.every((fn) => fn(r)));
                        resolve({ data: matched, error: null });
                    },
                };
                return chain;
            },
        });

        assert.deepEqual(await repo.findTrashedAssetIds({ userId: "user-1", workflowIds: [] }), []);
        assert.deepEqual(
            (await repo.findTrashedAssetIds({ userId: "user-1" })).sort(),
            ["wf-1", "wf-2"]
        );
        assert.deepEqual(
            await repo.findTrashedAssetIds({
                userId: "user-1",
                workflowIds: ["wf-1", "wf-3", "wf-active", "wf-missing"],
            }),
            ["wf-1"]
        );
    });

    it("TrashService.deleteTrashed bounds in-flight permanent deletes via BULK_DELETE_CONCURRENCY across 1, 10, 15, and clamped <1 / >15", async () => {
        const USER_A = "user-bulk-A";
        const origBulkConcurrencyEnv = process.env.BULK_DELETE_CONCURRENCY;
        try {
            const testCases = [
                { envValue: "1", expectedCap: 1, total: 6 },
                { envValue: "0", expectedCap: 1, total: 6 },
                { envValue: "-5", expectedCap: 1, total: 6 },
                { envValue: "10", expectedCap: 10, total: 24 },
                { envValue: "15", expectedCap: 15, total: 32 },
                { envValue: "99", expectedCap: 15, total: 32 },
            ];

            for (const { envValue, expectedCap, total } of testCases) {
                process.env.BULK_DELETE_CONCURRENCY = envValue;

                const ids = Array.from({ length: total }, (_, i) => `wf-conc-${i}`);
                let inFlight = 0;
                let maxInFlight = 0;

                const svc = new TrashService({
                    db: {
                        trash: {
                            findTrashedWorkflowIds: async ({ userId, workflowIds }) =>
                                userId === USER_A ? (workflowIds || ids) : [],
                        },
                        elements: { findByWorkflowId: async () => null },
                        characters: { findByCharacterId: async () => null },
                    },
                    assetService: {
                        authService: {
                            verifyAssetOwnershipBulk: async (wfIds, uid) => (uid === USER_A ? wfIds : null),
                        },
                        deleteAsset: async ({ assetId, workflowId }) => {
                            const targetId = assetId || workflowId;
                            inFlight += 1;
                            if (inFlight > maxInFlight) maxInFlight = inFlight;
                            await new Promise((resolve) => setTimeout(resolve, 10));
                            inFlight -= 1;
                            return { assetId: targetId, workflowId: targetId, deletedMediaCount: 1, storageFailures: [] };
                        },
                    },
                    elementService: { deleteElement: async () => ({}) },
                    characterService: { deleteCharacter: async () => ({}) },
                });

                const res = await svc.deleteTrashed({
                    userId: USER_A,
                    workflow_ids: ids,
                });

                assert.equal(res.ok, true);
                assert.equal(res.count, total);
                assert.equal(res.deleted_media_count, total);
                assert.deepEqual(res.deleted_workflow_ids, ids);
                assert.equal(inFlight, 0);
                assert.ok(
                    maxInFlight <= expectedCap,
                    `maxInFlight (${maxInFlight}) exceeded cap (${expectedCap}) for BULK_DELETE_CONCURRENCY=${envValue}`
                );
                assert.equal(
                    maxInFlight,
                    Math.min(expectedCap, total),
                    `Expected worker pool to saturate up to cap (${expectedCap}) for BULK_DELETE_CONCURRENCY=${envValue}`
                );
            }
        } finally {
            if (origBulkConcurrencyEnv === undefined) delete process.env.BULK_DELETE_CONCURRENCY;
            else process.env.BULK_DELETE_CONCURRENCY = origBulkConcurrencyEnv;
        }
    });
});

describe("Media Status Deletion Guard: TrashService.requestDelete & requestDeleteMany", () => {
    it("requestDelete rejects processing/pending/queued media (409 MEDIA_PROCESSING) on both trash=true and trash=false, hard-deletes failed-only directly, and trashes mixed or completed workflows", async () => {
        const trashRows = new Map();
        const permanentDeletes = [];
        const mediaByWf = new Map([
            ["wf-processing", [{ id: "m-1", status: "processing", url: null }]],
            ["wf-pending", [{ id: "m-2", status: "pending", url: null }]],
            ["wf-queued", [{ id: "m-3", status: "queued", url: null }]],
            [
                "wf-mixed-processing",
                [
                    { id: "m-4a", status: "completed", url: "https://cdn/ok.png" },
                    { id: "m-4b", status: "processing", url: null },
                ],
            ],
            ["wf-failed-only", [{ id: "m-5", status: "failed", url: null }]],
            [
                "wf-all-failed-multi",
                [
                    { id: "m-6a", status: "failed", url: null },
                    { id: "m-6b", status: "FAILED", url: null },
                ],
            ],
            [
                "wf-mixed-failed-completed",
                [
                    { id: "m-7a", status: "failed", url: null },
                    { id: "m-7b", status: "completed", url: "https://cdn/7.png" },
                ],
            ],
            ["wf-completed", [{ id: "m-8", status: "success", url: "https://cdn/8.png" }]],
            ["wf-empty", []],
        ]);

        const trashService = new TrashService({
            db: {
                trash: {
                    insertIfAbsent: async ({ workflowId, userId }) => {
                        if (trashRows.has(workflowId)) return null;
                        const row = { workflow_id: workflowId, user_id: userId };
                        trashRows.set(workflowId, row);
                        return row;
                    },
                },
                assetMedia: {
                    findMediaStatusesByAssetIds: async (ids) =>
                        new Map(ids.map((id) => [id, mediaByWf.get(id) || []])),
                },
                elements: { findByWorkflowId: async () => null },
                characters: { findByCharacterId: async () => null },
            },
            assetService: {
                authService: {
                    verifyAssetOwnership: async (id, uid) => uid === "user-1" && mediaByWf.has(id),
                    verifyAssetOwnershipBulk: async (ids, uid) =>
                        uid === "user-1" && ids.every((id) => mediaByWf.has(id)) ? ids : null,
                },
                deleteAsset: async ({ assetId, workflowId }) => {
                    const targetId = assetId || workflowId;
                    permanentDeletes.push(targetId);
                    trashRows.delete(targetId);
                    return {
                        assetId: targetId,
                        workflowId: targetId,
                        unlinkedMediaCount: 1,
                        deletedOrphanCount: 1,
                        deletedMediaCount: 1,
                        storageFailures: [],
                    };
                },
            },
            elementService: { deleteElement: async () => ({}) },
            characterService: { deleteCharacter: async () => ({}) },
        });

        // 1. In-flight statuses rejected for BOTH trash=true and trash=false with 0 mutations
        for (const wfId of ["wf-processing", "wf-pending", "wf-queued", "wf-mixed-processing"]) {
            for (const trash of [true, false]) {
                await assert.rejects(
                    () => trashService.requestDelete({ kind: "workflow", id: wfId, userId: "user-1", trash }),
                    (err) => {
                        assert.ok(err instanceof MediaConflictError);
                        assert.equal(err.statusCode, 409);
                        assert.equal(err.errorCode, "MEDIA_PROCESSING");
                        return true;
                    }
                );
            }
        }
        assert.equal(trashRows.size, 0);
        assert.equal(permanentDeletes.length, 0);

        // 2. Failed-only workflows bypass Trash and hard-delete directly on 1st delete (default trash=true)
        const failedRes = await trashService.requestDelete({ kind: "workflow", id: "wf-failed-only", userId: "user-1" });
        assert.equal("trashed" in failedRes, false, "Failed-only workflow must not return trashed: true");
        assert.equal(failedRes.workflowId, "wf-failed-only");
        assert.equal(failedRes.deletedMediaCount, 1);
        assert.equal(trashRows.has("wf-failed-only"), false, "Failed-only workflow must never enter public.trash");
        assert.deepEqual(permanentDeletes, ["wf-failed-only"]);

        const multiFailedRes = await trashService.requestDelete({ kind: "workflow", id: "wf-all-failed-multi", userId: "user-1" });
        assert.equal("trashed" in multiFailedRes, false);
        assert.equal(trashRows.has("wf-all-failed-multi"), false);
        assert.deepEqual(permanentDeletes, ["wf-failed-only", "wf-all-failed-multi"]);

        // 3. Mixed (failed + completed), completed, and empty workflows still move to Trash
        for (const wfId of ["wf-mixed-failed-completed", "wf-completed", "wf-empty"]) {
            const res = await trashService.requestDelete({ kind: "workflow", id: wfId, userId: "user-1" });
            assert.equal(res.trashed, true, `${wfId} must move to trash`);
            assert.equal(trashRows.has(wfId), true);
        }
        assert.deepEqual(permanentDeletes, ["wf-failed-only", "wf-all-failed-multi"]);
    });

    it("requestDeleteMany rejects upfront with 409 MEDIA_PROCESSING if any workflow is processing (0 mutations), and directly hard-deletes failed-only workflows while trashing completed ones", async () => {
        const trashRows = new Map();
        const permanentDeletes = [];
        const mediaByWf = new Map([
            ["wf-ok", [{ id: "m-1", status: "completed", url: "https://cdn/1.png" }]],
            ["wf-fail", [{ id: "m-2", status: "failed", url: null }]],
            ["wf-busy", [{ id: "m-3", status: "processing", url: null }]],
        ]);

        const trashService = new TrashService({
            db: {
                trash: {
                    insertIfAbsent: async ({ workflowId, userId }) => {
                        if (trashRows.has(workflowId)) return null;
                        const row = { workflow_id: workflowId, user_id: userId };
                        trashRows.set(workflowId, row);
                        return row;
                    },
                },
                assetMedia: {
                    findMediaStatusesByAssetIds: async (ids) =>
                        new Map(ids.map((id) => [id, mediaByWf.get(id) || []])),
                },
                elements: { findByWorkflowId: async () => null },
                characters: { findByCharacterId: async () => null },
            },
            assetService: {
                authService: {
                    verifyAssetOwnership: async (id, uid) => uid === "user-1" && mediaByWf.has(id),
                    verifyAssetOwnershipBulk: async (ids, uid) =>
                        uid === "user-1" && ids.every((id) => mediaByWf.has(id)) ? ids : null,
                },
                deleteAsset: async ({ assetId, workflowId }) => {
                    const targetId = assetId || workflowId;
                    permanentDeletes.push(targetId);
                    return {
                        assetId: targetId,
                        workflowId: targetId,
                        unlinkedMediaCount: 1,
                        deletedOrphanCount: 1,
                        deletedMediaCount: 1,
                        storageFailures: [],
                    };
                },
            },
            elementService: { deleteElement: async () => ({}) },
            characterService: { deleteCharacter: async () => ({}) },
        });

        // 1. Batch containing one processing workflow -> rejected upfront with 409 and 0 mutations
        await assert.rejects(
            () => trashService.requestDeleteMany({ ids: ["wf-ok", "wf-fail", "wf-busy"], userId: "user-1" }),
            (err) => {
                assert.ok(err instanceof MediaConflictError);
                assert.equal(err.statusCode, 409);
                assert.equal(err.errorCode, "MEDIA_PROCESSING");
                return true;
            }
        );
        assert.equal(trashRows.size, 0);
        assert.equal(permanentDeletes.length, 0);

        // 2. Batch containing [completed, failed-only] -> completed trashed, failed-only directly hard-deleted
        const res = await trashService.requestDeleteMany({ ids: ["wf-ok", "wf-fail"], userId: "user-1" });
        assert.equal(res.count, 2);
        assert.deepEqual(res.workflow_ids, ["wf-ok", "wf-fail"]);
        assert.equal(res.trashed, true);
        assert.equal(res.results[0].trashed, true);
        assert.equal("trashed" in res.results[1], false);
        assert.equal(trashRows.has("wf-ok"), true);
        assert.equal(trashRows.has("wf-fail"), false);
        assert.deepEqual(permanentDeletes, ["wf-fail"]);
    });

    it("T6: TrashService bulkDeleteWorkspace & deleteTrashed accept asset_ids and emit both *_asset_ids and *_workflow_ids", async () => {
        const trashRows = new Map();
        const deletedIds = [];
        const trashService = new TrashService({
            db: {
                trash: {
                    insertManyIfAbsent: async ({ assetIds, workflowIds, userId }) => {
                        const ids = assetIds || workflowIds || [];
                        const inserted = [];
                        for (const id of ids) {
                            if (!trashRows.has(id)) {
                                const row = { asset_id: id, workflow_id: id, user_id: userId };
                                trashRows.set(id, row);
                                inserted.push(row);
                            }
                        }
                        return inserted;
                    },
                    findTrashedWorkflowIds: async ({ userId, assetIds, workflowIds }) => {
                        const ids = assetIds || workflowIds;
                        return [...trashRows.values()]
                            .filter((r) => r.user_id === userId && (!ids || ids.includes(r.asset_id)))
                            .map((r) => r.asset_id);
                    },
                },
                assetMedia: {
                    findMediaStatusesByAssetIds: async (ids) =>
                        new Map(ids.map((id) => [id, [{ id: `m-${id}`, status: "success", url: "https://cdn/ok.png" }]])),
                },
            },
            assetService: {
                authService: {
                    verifyAssetOwnershipBulk: async (ids) => ids,
                },
                deleteAsset: async ({ assetId, workflowId }) => {
                    const targetId = assetId || workflowId;
                    deletedIds.push(targetId);
                    trashRows.delete(targetId);
                    return { assetId: targetId, workflowId: targetId, deletedMediaCount: 1, storageFailures: [] };
                },
            },
            elementService: { deleteElement: async () => ({}) },
            characterService: { deleteCharacter: async () => ({}) },
        });

        const bulkRes = await trashService.bulkDeleteWorkspace({
            userId: "user-1",
            asset_ids: ["assets/asset-1", "asset-2"],
        });
        assert.deepEqual(bulkRes.trashed_asset_ids, ["asset-1", "asset-2"]);
        assert.deepEqual(bulkRes.trashed_workflow_ids, ["asset-1", "asset-2"]);
        assert.deepEqual(bulkRes.already_trashed_asset_ids, []);
        assert.deepEqual(bulkRes.deleted_asset_ids, []);

        const permRes = await trashService.deleteTrashed({
            userId: "user-1",
            asset_ids: ["asset-1"],
        });
        assert.deepEqual(permRes.deleted_asset_ids, ["asset-1"]);
        assert.deepEqual(permRes.deleted_workflow_ids, ["asset-1"]);
        assert.deepEqual(deletedIds, ["asset-1"]);
    });

    it("Wave 1A: delegates permanent asset/character/element deletes through #media/tools with zero req leakage and legacy deleteWorkflow fallback", async () => {
        const assetDeleteArgs = [];
        const charDeleteArgs = [];
        const elemDeleteArgs = [];
        const mockReq = { headers: { authorization: "Bearer secret" } };

        const fakeDb = {
            assets: {
                softDeleteAsset: async () => null,
            },
            assetMedia: {
                findMediaStatusesByAssetIds: async () => new Map([["asset-1", [{ id: "m-1", status: "success" }]]]),
            },
            characters: {
                findById: async (id) => (id === "char-1" ? { id, user_id: "user-1" } : null),
            },
            elements: {
                findById: async (id) => (id === "elem-1" ? { id, user_id: "user-1" } : null),
            },
        };

        const trashService = new TrashService({
            db: fakeDb,
            assetService: {
                authService: {
                    verifyAssetOwnership: async () => true,
                    verifyAssetOwnershipBulk: async (ids) => ids,
                },
                deleteAsset: async (args) => {
                    assetDeleteArgs.push(args);
                    return { assetId: args.assetId, workflowId: args.assetId, deletedMediaCount: 1, storageFailures: [] };
                },
            },
            characterService: {
                deleteCharacter: async (args) => {
                    charDeleteArgs.push(args);
                    return { characterId: args.characterId, workflowId: args.characterId, deletedMediaCount: 0, storageFailures: [] };
                },
            },
            elementService: {
                deleteElement: async (elementId, userId) => {
                    elemDeleteArgs.push({ elementId, userId });
                    return { elementId, workflowId: elementId, deletedMediaCount: 0, storageFailures: [] };
                },
            },
        });

        setDb(fakeDb);
        try {
            await trashService.requestDelete({ kind: "asset", id: "asset-1", userId: "user-1", trash: false, req: mockReq });
            await trashService.requestDelete({ kind: "character", id: "char-1", userId: "user-1", req: mockReq });
            await trashService.requestDelete({ kind: "element", id: "elem-1", userId: "user-1", req: mockReq });

            assert.deepEqual(assetDeleteArgs, [{ assetId: "asset-1", userId: "user-1" }]);
            assert.equal("req" in assetDeleteArgs[0], false, "deleteAsset tool must not forward HTTP req");
            assert.deepEqual(charDeleteArgs, [{ characterId: "char-1", userId: "user-1" }]);
            assert.equal("req" in charDeleteArgs[0], false, "deleteCharacter tool must not forward HTTP req");
            assert.deepEqual(elemDeleteArgs, [{ elementId: "elem-1", userId: "user-1" }]);

            // Legacy assetService mock with deleteWorkflow only (no deleteAsset)
            const legacyCalls = [];
            const legacyTrashService = new TrashService({
                db: fakeDb,
                assetService: {
                    authService: { verifyAssetOwnership: async () => true },
                    deleteWorkflow: async (args) => {
                        legacyCalls.push(args);
                        return { assetId: args.assetId, workflowId: args.workflowId, deletedMediaCount: 0, storageFailures: [] };
                    },
                },
                characterService: { deleteCharacter: async () => ({}) },
                elementService: { deleteElement: async () => ({}) },
            });

            await legacyTrashService.permanentlyDeleteByWorkflowOwner({ assetId: "legacy-asset-1", userId: "user-1", req: mockReq });
            assert.equal(legacyCalls.length, 1);
            assert.equal(legacyCalls[0].assetId, "legacy-asset-1");
            assert.equal(legacyCalls[0].workflowId, "legacy-asset-1");
            assert.equal(legacyCalls[0].userId, "user-1");
            assert.equal(legacyCalls[0].req, mockReq);
        } finally {
            setDb(db);
        }
    });
});
}
