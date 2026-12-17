import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ProjectReadService } from "#workspace/tools";
import { MediaRepository, AssetRepository, ElementRepository, CharacterRepository } from "#media/tools";
import { supabase, supabaseAdmin } from "#shared/db/supabase.js";
import { assertOwns, configureOwnershipResolvers } from "#identity/tools";
import express from "express";
import http from "node:http";
import { assetsRouter } from "#media/api";
import { foldersRouter, projectsRouter } from "#workspace/api";
import { v1NotFoundHandler, v1ErrorHandler } from "../../../src/api/v1/middleware/v1ErrorHandler.js";
import { db, projectReadService, createOwnershipResolvers } from "../../../src/container.js";
const setDb = (targetDb) => configureOwnershipResolvers(createOwnershipResolvers(targetDb));
import { redisConnection, workerRedisConnection, rateLimitRedisConnection } from "#shared/redis";

// ─── Source: projectReadServiceFallback.test.js ───
{
describe("ProjectReadService - Primary Media Fallback & Items Attachment", () => {
    it("returns saved generation parameters in project data", async () => {
        const projectId = "11111111-1111-4111-8111-111111111111";
        const userId = "22222222-2222-4222-8222-222222222222";
        const workflowId = "33333333-3333-4333-8333-333333333333";
        const mediaId = "44444444-4444-4444-8444-444444444444";
        const parameters = { quality: "medium", resolution: "1k", aspect_ratio: "16:9" };
        const service = new ProjectReadService({
            db: {
                projects: { findById: async () => ({ id: projectId, user_id: userId }) },
                assets: {
                    findByProject: async () => [{
                        id: workflowId,
                        project_id: projectId,
                        workflow_type: "GENERATION",
                        primary_media_id: mediaId,
                    }],
                },
                media: {
                    findByProjectAll: async () => [{
                        id: mediaId,
                        project_id: projectId,
                        status: "failed",
                        url: null,
                        width: 1344,
                        height: 768,
                        step_id: "image_generation",
                        generation_config: {
                            model: "gpt_image_2",
                            prompt: "Saved failed prompt",
                            aspect_ratio: "16:9",
                            parameters,
                        },
                    }],
                },
                assetMedia: {
                    findRelationsByAssetIds: async () => [{
                        asset_id: workflowId,
                        workflow_id: workflowId,
                        media_id: mediaId,
                        role: "output",
                        is_primary: true,
                    }],
                },
                characters: { findByProjectOrWorkflowIds: async () => [] },
                elements: { findByWorkflowIds: async () => [] },
            },
        });

        const projectData = await service.getProjectData({ projectId, userId });

        assert.deepEqual(projectData.media[0].generationConfig.parameters, parameters);
    });

    it("selects generation_config when loading all project media", async () => {
        const originalFrom = supabase.from;
        const originalAdminFrom = supabaseAdmin.from;
        let selectedColumns = "";
        const mockFrom = () => ({
            select(columns) {
                selectedColumns = columns;
                return { eq: () => ({ order: async () => ({ data: [], error: null }) }) };
            },
        });
        supabase.from = mockFrom;
        supabaseAdmin.from = mockFrom;

        try {
            await new MediaRepository().findByProjectAll("project-id");
            assert.match(selectedColumns, /generation_config/);
        } finally {
            supabase.from = originalFrom;
            supabaseAdmin.from = originalAdminFrom;
        }
    });

    it("attributes media to workflow strictly via workflow_media without falling back to dropped wf.primary_media_id", async () => {
        const projectId = "11111111-1111-4111-8111-111111111111";
        const userId = "22222222-2222-4222-8222-222222222222";
        const targetMediaId = "33333333-3333-4333-8333-333333333333";
        const targetWorkflowId = "44444444-4444-4444-8444-444444444444";

        let workflowMediaRows = [];
        const origFrom = supabase.from;
        const origAdminFrom = supabaseAdmin.from;
        const mockFrom = (table) => {
            if (table === "project") {
                return {
                    select: () => ({
                        eq: (col, val) => ({
                            single: async () => {
                                if (val === projectId) {
                                    return {
                                        data: { id: projectId, user_id: userId, project_name: "Test Project" },
                                        error: null,
                                    };
                                }
                                return { data: null, error: { message: "Not found" } };
                            },
                        }),
                    }),
                };
            }
            if (table === "media") {
                return {
                    select: () => ({
                        eq: () => ({
                            order: async () => ({
                                data: [
                                    {
                                        id: targetMediaId,
                                        project_id: projectId,
                                        status: "success",
                                        url: "https://example.com/upload.jpg",
                                        width: 800,
                                        height: 600,
                                        step_id: "upload",
                                        create_time: new Date().toISOString(),
                                        generation_config: null,
                                    },
                                ],
                                error: null,
                            }),
                        }),
                    }),
                };
            }
            if (table === "workflow_media") {
                return {
                    select: () => ({
                        in: async () => ({
                            data: workflowMediaRows,
                            error: null,
                        }),
                    }),
                };
            }
            if (table === "element" || table === "characters") {
                return {
                    select: () => ({
                        in: async () => ({ data: [], error: null }),
                        eq: async () => ({ data: [], error: null }),
                        or: async () => ({ data: [], error: null }),
                    }),
                };
            }
            return origFrom.call(supabase, table);
        };
        supabase.from = mockFrom;
        supabaseAdmin.from = mockFrom;

        try {
            const mockDb = {
                projects: {
                    findById: async (pid) => (pid === projectId ? { id: projectId, user_id: userId, project_name: "Test Project" } : null),
                },
                assets: {
                    findByProject: async (pid) => [
                        {
                            id: targetWorkflowId,
                            project_id: pid,
                            display_name: "my_upload.jpg",
                            workflow_type: "UPLOAD",
                            folder_id: null,
                            create_time: new Date().toISOString(),
                        },
                    ],
                },
                assetMedia: {
                    findRelationsByAssetIds: async () => workflowMediaRows,
                },
                characters: {
                    findByProject: async () => [],
                },
                elements: {
                    findByProject: async () => [],
                },
            };

            const service = new ProjectReadService({ db: mockDb });

            // 1. Without a workflow_media row, media remains unlinked (no primary_media_id fallback)
            const withoutLink = await service.getProjectData({ projectId, userId });
            assert.equal(withoutLink.media.length, 1);
            assert.equal(withoutLink.media[0].workflowId, null);
            assert.equal(withoutLink.workflows[0].primary_media_id, "");
            assert.equal(withoutLink.workflows[0].items.length, 0);

            // 2. With canonical workflow_media row, media attributes cleanly and attaches to workflow.items
            workflowMediaRows = [
                {
                    workflow_id: targetWorkflowId,
                    media_id: targetMediaId,
                    role: "original",
                    is_primary: true,
                    created_at: new Date().toISOString(),
                },
            ];
            const result = await service.getProjectData({ projectId, userId });

            assert.equal(result.media.length, 1);
            const resolvedMedia = result.media[0];
            assert.equal(resolvedMedia.id, targetMediaId);
            assert.equal(resolvedMedia.workflowId, targetWorkflowId);
            assert.equal(resolvedMedia.workflow_id, targetWorkflowId);
            assert.equal(resolvedMedia.role, "original");
            assert.equal(resolvedMedia.status, "success");
            assert.equal(resolvedMedia.url, "https://example.com/upload.jpg");

            assert.equal(result.workflows.length, 1);
            const resolvedWorkflow = result.workflows[0];
            assert.equal(resolvedWorkflow.id, targetWorkflowId);
            assert.equal(resolvedWorkflow.primary_media_id, targetMediaId);
            assert.equal(resolvedWorkflow.items.length, 1);
            assert.equal(resolvedWorkflow.items[0].id, targetMediaId);
            assert.equal(resolvedWorkflow.items[0].url, "https://example.com/upload.jpg");
            assert.equal(resolvedWorkflow.media.length, 1);
        } finally {
            supabase.from = origFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });

    it("returns generatedImage metadata for edited media inside an UPLOAD workflow while preserving userUploadedImage on the original upload", async () => {
        const projectId = "11111111-1111-4111-8111-111111111111";
        const userId = "22222222-2222-4222-8222-222222222222";
        const workflowId = "55555555-5555-4555-8555-555555555555";
        const originalMediaId = "66666666-6666-4666-8666-666666666666";
        const editedMediaId = "77777777-7777-4777-8777-777777777777";

        const service = new ProjectReadService({
            db: {
                projects: { findById: async () => ({ id: projectId, user_id: userId, project_name: "Edit Upload Project" }) },
                assets: {
                    findByProject: async () => ({
                        active: [{
                            id: workflowId,
                            project_id: projectId,
                            display_name: "portrait_upload.png",
                            workflow_type: "UPLOAD",
                            create_time: "2026-11-25T07:00:00Z",
                        }],
                        trashed: [],
                    }),
                },
                media: {
                    findByProjectAll: async () => [
                        {
                            id: originalMediaId,
                            project_id: projectId,
                            status: "success",
                            url: "https://cdn.example.com/uploads/portrait.png",
                            width: 1024,
                            height: 1536,
                            step_id: "upload",
                            create_time: "2026-11-25T07:00:00Z",
                            generation_config: null,
                        },
                        {
                            id: editedMediaId,
                            project_id: projectId,
                            status: "success",
                            url: "https://cdn.example.com/edits/portrait-relit.png",
                            width: 1024,
                            height: 1536,
                            step_id: "image_relight",
                            create_time: "2026-11-25T07:05:00Z",
                            generation_config: {
                                prompt: "Warm golden studio relight",
                                model: "nanobana_2",
                                edit_type: "relight",
                                source_media_id: originalMediaId,
                                aspect_ratio: "2:3",
                                parameters: { resolution: "1k" },
                            },
                        },
                    ],
                },
                assetMedia: {
                    findRelationsByAssetIds: async () => [
                        {
                            asset_id: workflowId,
                            workflow_id: workflowId,
                            media_id: originalMediaId,
                            role: "original",
                            is_primary: false,
                        },
                        {
                            asset_id: workflowId,
                            workflow_id: workflowId,
                            media_id: editedMediaId,
                            role: "output",
                            is_primary: true,
                        },
                    ],
                },
                characters: { findByProjectOrWorkflowIds: async () => [] },
                elements: { findByWorkflowIds: async () => [] },
            },
        });

        const projectData = await service.getProjectData({ projectId, userId });
        const origDto = projectData.media.find((m) => m.id === originalMediaId);
        const editDto = projectData.media.find((m) => m.id === editedMediaId);

        assert.ok(origDto, "original uploaded media must be present");
        assert.equal(origDto.image.generatedImage, null);
        assert.deepEqual(origDto.image.userUploadedImage, { aspectRatio: "2:3" });

        assert.ok(editDto, "edited media inside UPLOAD workflow must be present");
        assert.equal(editDto.is_primary, true);
        assert.equal(editDto.image.userUploadedImage, undefined, "edited output must not be tagged as userUploadedImage");
        assert.ok(editDto.image.generatedImage, "edited output inside UPLOAD workflow must expose generatedImage metadata");
        assert.equal(editDto.image.generatedImage.prompt, "Warm golden studio relight");
        assert.equal(editDto.image.generatedImage.modelNameType, "nanobana_2");
        assert.equal(editDto.image.generatedImage.workflowId, workflowId);
        assert.equal(editDto.image.generatedImage.aspectRatio, "2:3");
        assert.equal(editDto.image.generatedImage.url, "https://cdn.example.com/edits/portrait-relit.png");
        assert.equal(editDto.image.generatedImage.editType, "relight");
        assert.equal(editDto.image.generatedImage.sourceMediaId, originalMediaId);
        assert.deepEqual(editDto.mediaMetadata.requestData.imageGenerationRequestData, {});
    });

    it("returns standalone characters and elements with embedded media even when project has zero workflows, without leaking entity-only media into formattedMedia", async () => {
        const projectId = "11111111-1111-4111-8111-111111111111";
        const userId = "22222222-2222-4222-8222-222222222222";
        const charId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
        const elemId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
        const charSheetMediaId = "m-char-sheet-1";
        const charDetailMediaId = "m-char-detail-1";
        const elemRefMediaId = "m-elem-ref-1";

        const service = new ProjectReadService({
            db: {
                projects: { findById: async () => ({ id: projectId, user_id: userId, project_name: "Standalone Entities Project" }) },
                assets: {
                    findByProject: async () => ({ active: [], trashed: [] }),
                },
                media: {
                    findByProjectAll: async () => [
                        {
                            id: charSheetMediaId,
                            project_id: projectId,
                            status: "success",
                            url: "https://cdn.example.com/char-sheet.png",
                            width: 1024,
                            height: 1024,
                            step_id: "character_sheet",
                            create_time: "2026-12-04T10:00:00Z",
                        },
                        {
                            id: charDetailMediaId,
                            project_id: projectId,
                            status: "success",
                            url: "https://cdn.example.com/char-detail.png",
                            width: 800,
                            height: 800,
                            step_id: "upload",
                            create_time: "2026-12-04T10:01:00Z",
                        },
                        {
                            id: elemRefMediaId,
                            project_id: projectId,
                            status: "success",
                            url: "https://cdn.example.com/elem-ref.png",
                            width: 640,
                            height: 640,
                            step_id: "upload",
                            create_time: "2026-12-04T10:02:00Z",
                        },
                    ],
                },
                assetMedia: {
                    findRelationsByAssetIds: async () => [],
                },
                characters: {
                    findByProject: async (pid) => pid === projectId
                        ? [{ id: charId, project_id: projectId, user_id: userId, name: "Aria" }]
                        : [],
                },
                elements: {
                    findByProject: async (pid) => pid === projectId
                        ? [{ id: elemId, project_id: projectId, user_id: userId, name: "Relic Sword", is_favorited: true }]
                        : [],
                },
                characterMedia: {
                    findByCharacterIds: async (ids) => ids.includes(charId)
                        ? [
                            { id: "cm-link-1", character_id: charId, media_id: charSheetMediaId, role: "sheet", created_at: "2026-12-04T10:00:00Z" },
                            { id: "cm-link-2", character_id: charId, media_id: charDetailMediaId, role: "detail", created_at: "2026-12-04T10:01:00Z" },
                        ]
                        : [],
                },
                elementMedia: {
                    findByElementIds: async (ids) => ids.includes(elemId)
                        ? [
                            { id: "em-link-1", element_id: elemId, media_id: elemRefMediaId, is_cover: true, created_at: "2026-12-04T10:02:00Z" },
                        ]
                        : [],
                },
            },
        });

        const data = await service.getProjectData({ projectId, userId });

        assert.deepEqual(data.workflows, []);
        assert.deepEqual(data.media, [], "character-only and element-only media must NOT leak into project media list");

        assert.equal(data.characters.length, 1);
        const charDto = data.characters[0];
        assert.equal(charDto.id, charId);
        assert.equal(charDto.sheet_media_id, charSheetMediaId);
        assert.equal(charDto.sheetMediaId, charSheetMediaId);
        assert.equal(charDto.sheet_media_url, "https://cdn.example.com/char-sheet.png");
        assert.equal(charDto.sheetMediaUrl, "https://cdn.example.com/char-sheet.png");
        assert.equal("primary_media_id" in charDto, false, "character must not emit legacy primary_media_id");
        assert.equal("primaryMediaId" in charDto, false, "character must not emit legacy primaryMediaId");
        assert.equal("primary_media_url" in charDto, false, "character must not emit legacy primary_media_url");
        assert.equal("primaryMediaUrl" in charDto, false, "character must not emit legacy primaryMediaUrl");
        assert.equal(charDto.media.length, 2);
        assert.deepEqual(charDto.media.map((m) => m.id), [charSheetMediaId, charDetailMediaId]);
        assert.equal(charDto.media[0].role, "sheet");
        assert.equal(charDto.media[1].role, "detail");
        for (const m of charDto.media) {
            assert.equal("is_primary" in m, false, "character media item must not expose is_primary");
            assert.equal("isPrimary" in m, false, "character media item must not expose isPrimary");
        }

        assert.equal(data.elements.length, 1);
        const elemDto = data.elements[0];
        assert.equal(elemDto.id, elemId);
        assert.equal(elemDto.is_favorited, true);
        assert.equal(elemDto.cover_media_id, elemRefMediaId);
        assert.equal(elemDto.coverMediaId, elemRefMediaId);
        assert.equal(elemDto.cover_media_url, "https://cdn.example.com/elem-ref.png");
        assert.equal(elemDto.coverMediaUrl, "https://cdn.example.com/elem-ref.png");
        assert.equal("primary_media_id" in elemDto, false, "element must not emit legacy primary_media_id");
        assert.equal("primaryMediaId" in elemDto, false, "element must not emit legacy primaryMediaId");
        assert.equal("primary_media_url" in elemDto, false, "element must not emit legacy primary_media_url");
        assert.equal("primaryMediaUrl" in elemDto, false, "element must not emit legacy primaryMediaUrl");
        assert.equal(elemDto.media.length, 1);
        assert.equal(elemDto.media[0].id, elemRefMediaId);
        assert.equal(elemDto.media[0].url, "https://cdn.example.com/elem-ref.png");
        assert.equal(elemDto.media[0].is_cover, true);
        assert.equal(elemDto.media[0].isCover, true);
        assert.equal("role" in elemDto.media[0], false, "element media item must not expose role");
        assert.equal("mediaRole" in elemDto.media[0], false, "element media item must not expose mediaRole");
        assert.equal("is_primary" in elemDto.media[0], false, "element media item must not expose is_primary");
        assert.equal("isPrimary" in elemDto.media[0], false, "element media item must not expose isPrimary");
    });

    it("keeps shared media visible on active workflows while embedding on characters/elements, stops overlaying entity names onto workflow display_name, and filters leftover sheet workflows", async () => {
        const projectId = "11111111-1111-4111-8111-111111111111";
        const userId = "22222222-2222-4222-8222-222222222222";
        const uploadWfId = "wf-upload-1";
        const legacySheetWfId = "wf-legacy-char-sheet";
        const legacyElemSheetWfId = "wf-legacy-elem-sheet";
        const sharedMediaId = "m-shared-1";
        const charOnlyMediaId = "m-char-only-1";

        const service = new ProjectReadService({
            db: {
                projects: { findById: async () => ({ id: projectId, user_id: userId, project_name: "Shared Media Project" }) },
                assets: {
                    findByProject: async () => ({
                        active: [
                            { id: uploadWfId, project_id: projectId, display_name: "Original Upload Title", workflow_type: "UPLOAD", create_time: "2026-12-04T10:00:00Z" },
                            { id: legacySheetWfId, project_id: projectId, display_name: "Legacy Char Sheet", workflow_type: "CHARACTER_SHEET", create_time: "2026-12-04T09:00:00Z" },
                            { id: legacyElemSheetWfId, project_id: projectId, display_name: "Legacy Elem Sheet", workflow_type: "ELEMENT_SHEET", create_time: "2026-12-04T08:00:00Z" },
                        ],
                        trashed: [
                            { id: "wf-trashed-sheet", project_id: projectId, display_name: "Trashed Sheet", workflow_type: "CHARACTER_SHEET", create_time: "2026-12-04T07:00:00Z", deleted_at: "2026-12-04T07:30:00Z" },
                        ],
                    }),
                },
                media: {
                    findByProjectAll: async () => [
                        { id: sharedMediaId, project_id: projectId, status: "success", url: "https://cdn.example.com/shared.png", width: 1024, height: 1024, step_id: "upload", create_time: "2026-12-04T10:00:00Z" },
                        { id: charOnlyMediaId, project_id: projectId, status: "success", url: "https://cdn.example.com/char-only.png", width: 1024, height: 1024, step_id: "upload", create_time: "2026-12-04T10:01:00Z" },
                    ],
                },
                assetMedia: {
                    findRelationsByAssetIds: async (wfIds) => [
                        { asset_id: uploadWfId, workflow_id: uploadWfId, media_id: sharedMediaId, role: "original", is_primary: true },
                        { asset_id: legacySheetWfId, workflow_id: legacySheetWfId, media_id: charOnlyMediaId, role: "sheet", is_primary: true },
                    ].filter((r) => wfIds.includes(r.workflow_id)),
                },
                characters: {
                    findByProject: async () => [
                        // Even if a character shares an id with a workflow in legacy data, it must NOT overwrite workflow display_name
                        { id: uploadWfId, project_id: projectId, user_id: userId, name: "Character Name Should Not Overlay" },
                    ],
                },
                elements: {
                    findByProject: async () => [],
                },
                characterMedia: {
                    findByCharacterIds: async () => [
                        { id: "cm-1", character_id: uploadWfId, media_id: sharedMediaId, role: "sheet", created_at: "2026-12-04T10:00:00Z" },
                        { id: "cm-2", character_id: uploadWfId, media_id: charOnlyMediaId, role: "detail", created_at: "2026-12-04T10:01:00Z" },
                    ],
                },
                elementMedia: {
                    findByElementIds: async () => [],
                },
            },
        });

        const data = await service.getProjectData({ projectId, userId });

        // Leftover CHARACTER_SHEET & ELEMENT_SHEET workflows excluded from active and trashed
        assert.deepEqual(data.workflows.map((w) => w.id), [uploadWfId]);
        assert.deepEqual(data.trashedWorkflows, []);

        // Workflow display_name is NOT overlaid by character name
        assert.equal(data.workflows[0].display_name, "Original Upload Title");
        assert.equal(data.workflows[0].metadata.displayName, "Original Upload Title");

        // Shared media appears BOTH in general workflow media AND on the character; charOnlyMediaId does NOT leak into data.media
        assert.deepEqual(data.media.map((m) => m.id), [sharedMediaId]);
        assert.deepEqual(data.workflows[0].media.map((m) => m.id), [sharedMediaId]);
        assert.deepEqual(data.characters[0].media.map((m) => m.id), [sharedMediaId, charOnlyMediaId]);
        assert.equal(data.characters[0].sheet_media_id, sharedMediaId);
        assert.equal(data.characters[0].sheetMediaId, sharedMediaId);
        assert.equal(data.characters[0].sheet_media_url, "https://cdn.example.com/shared.png");
        assert.equal(data.characters[0].sheetMediaUrl, "https://cdn.example.com/shared.png");
        assert.equal("primary_media_id" in data.characters[0], false);
        assert.equal("primary_media_url" in data.characters[0], false);
    });
});
}

// ─── Source: projectReadServiceTrashRework.test.js ───
{
/**
 * Builds an in-memory Supabase table query simulator supporting
 * select, eq, in, not, is, or, ilike, order, range, limit, maybeSingle, single.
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

            const applyFilters = () => {
                return rows.filter((row) =>
                    filters.every((fn) => fn(row))
                );
            };

            const execute = () => {
                let matched = applyFilters();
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
                return { data: matched, error: null };
            };

            const builder = {
                select() { return builder; },
                eq(col, val) {
                    filters.push((row) => row[col] === val);
                    return builder;
                },
                in(col, vals) {
                    const set = new Set(vals);
                    filters.push((row) => set.has(row[col]));
                    return builder;
                },
                not(col, op, val) {
                    if (op === "is" && val === null) {
                        filters.push((row) => row[col] !== null && row[col] !== undefined);
                    }
                    return builder;
                },
                is(col, val) {
                    filters.push((row) => (row[col] ?? null) === val);
                    return builder;
                },
                or(expr) {
                    filters.push((row) => {
                        const parts = expr.split(",");
                        return parts.some((p) => {
                            const [field, op, val] = p.split(".");
                            if (op === "eq") return row[field] === val;
                            if (op === "in") {
                                const list = val.replace(/^\(|\)$/g, "").split(",");
                                return list.includes(row[field]);
                            }
                            return false;
                        });
                    });
                    return builder;
                },
                order(column, { ascending = true } = {}) {
                    orders.push({ col: column, ascending });
                    return builder;
                },
                range(from, to) {
                    rangeSpec = { from, to };
                    return builder;
                },
                limit(count) {
                    limitCount = count;
                    return builder;
                },
                then(resolve, reject) {
                    try {
                        const res = execute();
                        return Promise.resolve(resolve(res));
                    } catch (err) {
                        return Promise.reject(reject ? reject(err) : err);
                    }
                },
            };
            return builder;
        },
    };
}

describe("ProjectReadService: Trash Rework & Media Isolation", () => {
    it("STEP 1: Trashed workflow media must NOT appear in projectContents.media, but appears in projectContents.trashedWorkflows", async () => {
        const tables = {
            project: [{ id: "proj-1", project_name: "Studio Proj", user_id: "user-1" }],
            workflow: [
                {
                    id: "wf-active",
                    project_id: "proj-1",
                    display_name: "Active Generation",
                    workflow_type: "GENERATION",
                    create_time: "2026-10-25T10:00:00.000Z",
                    primary_media_id: "media-active",
                },
                {
                    id: "wf-trashed",
                    project_id: "proj-1",
                    display_name: "Trashed Generation",
                    workflow_type: "GENERATION",
                    create_time: "2026-10-25T11:00:00.000Z",
                    primary_media_id: "media-trashed",
                    deleted_at: "2026-10-25T12:00:00.000Z",
                },
            ],
            element: [],
            characters: [],
            media: [
                {
                    id: "media-active",
                    project_id: "proj-1",
                    url: "https://storage/active.png",
                    width: 1024,
                    height: 1024,
                    status: "completed",
                    create_time: "2026-10-25T10:01:00.000Z",
                },
                {
                    id: "media-trashed",
                    project_id: "proj-1",
                    url: "https://storage/trashed.png",
                    width: 1024,
                    height: 1024,
                    status: "completed",
                    create_time: "2026-10-25T11:01:00.000Z",
                },
            ],
            workflow_media: [
                {
                    workflow_id: "wf-active",
                    media_id: "media-active",
                    role: "output",
                    is_primary: true,
                    created_at: "2026-10-25T10:01:00.000Z",
                },
                {
                    workflow_id: "wf-trashed",
                    media_id: "media-trashed",
                    role: "output",
                    is_primary: true,
                    created_at: "2026-10-25T11:01:00.000Z",
                },
            ],
            trash: [
                { id: "t-1", asset_id: "wf-trashed", user_id: "user-1", deleted_at: "2026-10-25T12:00:00.000Z" },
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
                elements: new ElementRepository(),
                characters: new CharacterRepository(),
                media: { findByProjectAll: async () => tables.media },
                assetMedia: {
                    findRelationsByAssetIds: async (wfIds) =>
                        tables.workflow_media.filter((wm) => wfIds.includes(wm.workflow_id)),
                },
            };
            const service = new ProjectReadService({ db });

            const result = await service.getProjectData({ projectId: "proj-1", userId: "user-1" });

            // Active workflows must contain ONLY wf-active
            assert.deepEqual(
                result.workflows.map((w) => w.id),
                ["wf-active"],
                "projectContents.workflows must contain only active workflows"
            );

            // Active media must contain ONLY media-active (media-trashed must NOT appear!)
            assert.deepEqual(
                result.media.map((m) => m.id),
                ["media-active"],
                "projectContents.media must contain only active media, excluding media from trashed workflows"
            );

            // trashedWorkflows must contain wf-trashed with its media and deleted_at
            assert.ok(Array.isArray(result.trashedWorkflows), "trashedWorkflows must be an array");
            assert.equal(result.trashedWorkflows.length, 1, "trashedWorkflows must contain exactly 1 item");
            const trashedWf = result.trashedWorkflows[0];
            assert.equal(trashedWf.id, "wf-trashed");
            assert.equal(trashedWf.display_name, "Trashed Generation");
            assert.equal(trashedWf.deleted_at, "2026-10-25T12:00:00.000Z");
            assert.equal(trashedWf.primary_media_id, "media-trashed");
            assert.ok(Array.isArray(trashedWf.media), "trashed workflow must have media array");
            assert.equal(trashedWf.media.length, 1);
            assert.equal(trashedWf.media[0].id, "media-trashed");
            assert.equal(trashedWf.media[0].url, "https://storage/trashed.png");
        } finally {
            supabase.from = origSupabaseFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });

    it("STEP 2: Empty trash returns empty trashedWorkflows array; restore brings workflow and media back to active arrays; foreign project throws 404", async () => {
        const tables = {
            project: [
                { id: "proj-1", project_name: "Studio Proj", user_id: "user-1" },
                { id: "proj-foreign", project_name: "Foreign Proj", user_id: "user-other" },
            ],
            workflow: [
                {
                    id: "wf-1",
                    project_id: "proj-1",
                    display_name: "Test Generation",
                    workflow_type: "GENERATION",
                    create_time: "2026-10-25T10:00:00.000Z",
                    primary_media_id: "media-1",
                },
            ],
            element: [],
            characters: [],
            media: [
                {
                    id: "media-1",
                    project_id: "proj-1",
                    url: "https://storage/1.png",
                    width: 1024,
                    height: 1024,
                    status: "completed",
                    create_time: "2026-10-25T10:01:00.000Z",
                },
            ],
            workflow_media: [
                {
                    workflow_id: "wf-1",
                    media_id: "media-1",
                    role: "output",
                    is_primary: true,
                    created_at: "2026-10-25T10:01:00.000Z",
                },
            ],
            trash: [],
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
                elements: new ElementRepository(),
                characters: new CharacterRepository(),
                media: { findByProjectAll: async () => tables.media },
                assetMedia: {
                    findRelationsByAssetIds: async (wfIds) =>
                        tables.workflow_media.filter((wm) => wfIds.includes(wm.workflow_id)),
                },
            };
            setDb(db);
            const service = new ProjectReadService({ db });

            // A: Project without trash -> trashedWorkflows is empty array
            const resClean = await service.getProjectData({ projectId: "proj-1", userId: "user-1" });
            assert.deepEqual(resClean.trashedWorkflows, []);
            assert.equal(resClean.workflows.length, 1);
            assert.equal(resClean.media.length, 1);

            // B: Foreign project -> throws 404
            const prevBypass = process.env.DEV_AUTH_BYPASS;
            process.env.DEV_AUTH_BYPASS = "false";
            try {
                await assert.rejects(
                    async () => service.getProjectData({ projectId: "proj-foreign", userId: "user-1" }),
                    (err) => err?.statusCode === 404,
                    "Accessing another user's project must throw 404"
                );
            } finally {
                process.env.DEV_AUTH_BYPASS = prevBypass;
            }

            // C: Move wf-1 to trash -> sets assets.deleted_at, moves to trashedWorkflows, excluded from active
            tables.workflow[0].deleted_at = "2026-10-25T12:00:00.000Z";
            const resTrashed = await service.getProjectData({ projectId: "proj-1", userId: "user-1" });
            assert.deepEqual(resTrashed.workflows, []);
            assert.deepEqual(resTrashed.media, []);
            assert.equal(resTrashed.trashedWorkflows.length, 1);
            assert.equal(resTrashed.trashedWorkflows[0].id, "wf-1");

            // D: Restore wf-1 (clear assets.deleted_at) -> reappears in workflows and media, disappears from trashedWorkflows
            tables.workflow[0].deleted_at = null;
            const resRestored = await service.getProjectData({ projectId: "proj-1", userId: "user-1" });
            assert.equal(resRestored.workflows.length, 1);
            assert.equal(resRestored.workflows[0].id, "wf-1");
            assert.equal(resRestored.media.length, 1);
            assert.equal(resRestored.media[0].id, "media-1");
            assert.deepEqual(resRestored.trashedWorkflows, []);
        } finally {
            supabase.from = origSupabaseFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });

    it("STEP 3: When trash table query fails (e.g. migration not applied), active workflows are still preserved", async () => {
        const tables = {
            project: [{ id: "proj-1", project_name: "Studio Proj", user_id: "user-1" }],
            workflow: [
                {
                    id: "wf-1",
                    project_id: "proj-1",
                    display_name: "Active 1",
                    workflow_type: "GENERATION",
                    create_time: "2026-10-25T10:00:00.000Z",
                    primary_media_id: "media-1",
                },
            ],
            element: [],
            characters: [],
            media: [
                {
                    id: "media-1",
                    project_id: "proj-1",
                    url: "https://storage/1.png",
                    width: 1024,
                    height: 1024,
                    status: "completed",
                    create_time: "2026-10-25T10:01:00.000Z",
                },
            ],
            workflow_media: [
                {
                    workflow_id: "wf-1",
                    media_id: "media-1",
                    role: "output",
                    is_primary: true,
                    created_at: "2026-10-25T10:01:00.000Z",
                },
            ],
        };

        const client = createTableClient(tables);
        const origFrom = client.from;
        client.from = (tableName) => {
            if (tableName === "trash") {
                return {
                    select() {
                        return {
                            in() {
                                return Promise.reject(new Error('relation "trash" does not exist'));
                            },
                        };
                    },
                };
            }
            return origFrom(tableName);
        };

        const origSupabaseFrom = supabase.from;
        const origAdminFrom = supabaseAdmin.from;
        supabase.from = client.from.bind(client);
        supabaseAdmin.from = client.from.bind(client);

        try {
            const assetRepo = new AssetRepository("workflow");
            const dbMock = {
                assets: assetRepo,
                projects: {
                    findById: async () => ({ id: "proj-1", project_name: "Studio Proj", user_id: "user-1" }),
                },
                media: {
                    findByProjectAll: async () => tables.media,
                },
                assetMedia: {
                    findRelationsByAssetIds: async () => tables.workflow_media,
                },
                elements: new ElementRepository("element"),
                characters: new CharacterRepository("characters"),
            };

            const service = new ProjectReadService({ db: dbMock });
            const res = await service.getProjectData({ projectId: "proj-1", userId: "user-1" });

            assert.equal(res.workflows.length, 1, "Active workflows should be preserved even if trash table fails");
            assert.equal(res.workflows[0].id, "wf-1");
            assert.deepEqual(res.trashedWorkflows, []);
        } finally {
            supabase.from = origSupabaseFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });

    it("Active workflows and elements are returned when workflow table does not have primary_media_id (ADR-0007)", async () => {
        const tables = {
            workflow: [
                {
                    id: "wf-1",
                    project_id: "proj-1",
                    display_name: "Workflow 1",
                    create_time: "2026-10-25T10:00:00.000Z",
                    workflow_type: "GENERATION",
                    folder_id: null,
                    favorited: false,
                },
            ],
            trash: [],
            media: [
                {
                    id: "media-1",
                    project_id: "proj-1",
                    url: "https://storage/1.png",
                    width: 1024,
                    height: 1024,
                    status: "completed",
                    create_time: "2026-10-25T10:01:00.000Z",
                },
            ],
            workflow_media: [
                {
                    workflow_id: "wf-1",
                    media_id: "media-1",
                    role: "output",
                    is_primary: true,
                    created_at: "2026-10-25T10:01:00.000Z",
                },
            ],
            element: [],
            characters: [],
        };

        const client = createTableClient(tables);
        const origFrom = client.from;
        client.from = (tableName) => {
            const builder = origFrom(tableName);
            const origSelect = builder.select;
            builder.select = (cols) => {
                if (tableName === "workflow" && typeof cols === "string" && cols.includes("primary_media_id")) {
                    const failBuilder = {
                        order() { return failBuilder; },
                        eq() { return Promise.reject(new Error("column workflow.primary_media_id does not exist")); },
                    };
                    return failBuilder;
                }
                return origSelect(cols);
            };
            return builder;
        };

        const origSupabaseFrom = supabase.from;
        const origAdminFrom = supabaseAdmin.from;
        supabase.from = client.from.bind(client);
        supabaseAdmin.from = client.from.bind(client);

        try {
            const assetRepo = new AssetRepository("workflow");
            const dbMock = {
                assets: assetRepo,
                projects: {
                    findById: async () => ({ id: "proj-1", project_name: "Studio Proj", user_id: "user-1" }),
                },
                media: {
                    findByProjectAll: async () => tables.media,
                },
                assetMedia: {
                    findRelationsByAssetIds: async () => tables.workflow_media,
                },
                elements: new ElementRepository("element"),
                characters: new CharacterRepository("characters"),
            };

            const service = new ProjectReadService({ db: dbMock });
            const res = await service.getProjectData({ projectId: "proj-1", userId: "user-1" });

            assert.equal(res.workflows.length, 1, "Workflows must be returned when primary_media_id is omitted/dropped from workflow table");
            assert.equal(res.workflows[0].id, "wf-1");
            assert.equal(res.workflows[0].primary_media_id, "media-1", "primary_media_id should be derived from workflow_media.is_primary");
        } finally {
            supabase.from = origSupabaseFrom;
            supabaseAdmin.from = origAdminFrom;
        }
    });
});
}

// ─── Source: assetListingWithFolders.test.js ───
{
process.env.NODE_ENV = "test";

describe("Asset Listing with Folder Filters & Pagination (/v1/assets & /v1/folders + ProjectReadService)", () => {
  let server;
  let baseUrl;
  let origGetUser;

  let origProjects;
  let origFolders;
  let origAssets;
  let origAssetMedia;

  const PROJ_A = "00000000-0000-4000-8000-0000000000a1";
  const PROJ_B = "00000000-0000-4000-8000-0000000000b1";
  const FOLDER_ROOT_1 = "10000000-0000-4000-8000-000000000001";
  const FOLDER_SUB_1 = "10000000-0000-4000-8000-000000000002";
  const FOLDER_ROOT_2 = "10000000-0000-4000-8000-000000000003";
  const FOLDER_FOREIGN = "10000000-0000-4000-8000-000000000099";

  // In-memory data store for the test suite
  let projects = [];
  let folders = [];
  let workflows = [];

  before(async () => {
    origGetUser = supabase.auth.getUser;
    supabase.auth.getUser = async (token) => {
      if (token === "token-user-A") {
        return { data: { user: { id: "user-A" } }, error: null };
      }
      if (token === "token-user-B") {
        return { data: { user: { id: "user-B" } }, error: null };
      }
      return { data: { user: null }, error: new Error("Invalid token") };
    };

    const app = express();
    app.use(express.json());
    app.use("/v1/assets", assetsRouter);
    app.use("/v1/folders", foldersRouter);
    app.use("/v1/projects", projectsRouter);
    app.use(v1NotFoundHandler);
    app.use(v1ErrorHandler);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    supabase.auth.getUser = origGetUser;
    try {
      await redisConnection?.quit().catch(() => redisConnection?.disconnect());
      await workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect());
      await rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect());
    } catch {}
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    origProjects = { ...db.projects };
    origFolders = { ...db.folders };
    origAssets = { ...db.assets };
    origAssetMedia = { ...db.assetMedia };

    projects = [
      { id: PROJ_A, user_id: "user-A", project_name: "Project Alpha" },
      { id: PROJ_B, user_id: "user-B", project_name: "Project Beta" },
    ];

    folders = [
      {
        id: FOLDER_ROOT_1,
        project_id: PROJ_A,
        user_id: "user-A",
        parent_id: null,
        name: "Scenes",
        color: "#3B82F6",
        description: "All creative scenes",
        position: 0,
        created_at: "2026-10-07T10:00:00.000Z",
        updated_at: "2026-10-07T10:00:00.000Z",
      },
      {
        id: FOLDER_SUB_1,
        project_id: PROJ_A,
        user_id: "user-A",
        parent_id: FOLDER_ROOT_1,
        name: "Scene 1",
        color: null,
        description: null,
        position: 0,
        created_at: "2026-10-07T10:05:00.000Z",
        updated_at: "2026-10-07T10:05:00.000Z",
      },
      {
        id: FOLDER_ROOT_2,
        project_id: PROJ_A,
        user_id: "user-A",
        parent_id: null,
        name: "Characters",
        color: "#10B981",
        description: "Character concepts",
        position: 1,
        created_at: "2026-10-07T10:10:00.000Z",
        updated_at: "2026-10-07T10:10:00.000Z",
      },
      {
        id: FOLDER_FOREIGN,
        project_id: PROJ_B,
        user_id: "user-B",
        parent_id: null,
        name: "Foreign Folder",
        color: null,
        description: null,
        position: 0,
        created_at: "2026-10-07T10:00:00.000Z",
        updated_at: "2026-10-07T10:00:00.000Z",
      },
    ];

    workflows = [
      {
        id: "20000000-0000-4000-8000-000000000001",
        project_id: PROJ_A,
        user_id: "user-A",
        folder_id: null,
        display_name: "Root Asset 1",
        source_type: "upload",
        create_time: "2026-10-07T11:00:00.000Z",
      },
      {
        id: "20000000-0000-4000-8000-000000000002",
        project_id: PROJ_A,
        user_id: "user-A",
        folder_id: FOLDER_ROOT_1,
        display_name: "In Root 1",
        source_type: "upload",
        create_time: "2026-10-07T11:05:00.000Z",
      },
      {
        id: "20000000-0000-4000-8000-000000000003",
        project_id: PROJ_A,
        user_id: "user-A",
        folder_id: FOLDER_SUB_1,
        display_name: "In Sub 1",
        source_type: "upload",
        create_time: "2026-10-07T11:10:00.000Z",
      },
      {
        id: "20000000-0000-4000-8000-000000000004",
        project_id: PROJ_A,
        user_id: "user-A",
        folder_id: FOLDER_ROOT_2,
        display_name: "In Root 2",
        source_type: "upload",
        create_time: "2026-10-07T11:15:00.000Z",
      },
      {
        id: "20000000-0000-4000-8000-000000000005",
        project_id: PROJ_B,
        user_id: "user-B",
        folder_id: null,
        display_name: "Foreign WF",
        source_type: "upload",
        create_time: "2026-10-07T11:20:00.000Z",
      },
    ];

    db.projects.findByUser = async (userId, projectId) =>
      projects.filter((p) => p.user_id === userId && (!projectId || p.id === projectId));
    db.projects.findOwnedProject = async (projectId, userId) =>
      projects.find((p) => p.id === projectId && p.user_id === userId) || null;
    db.projects.findById = async (id) => projects.find((p) => p.id === id) || null;

    db.folders.listByProject = async (projectId, userId) =>
      folders.filter((f) => f.project_id === projectId && f.user_id === userId);
    db.folders.listPaginated = async ({ userId, projectId = null, limit = 50 }) => {
      const items = folders
        .filter((f) => f.user_id === userId && (!projectId || f.project_id === projectId))
        .slice(0, limit);
      return { items, hasMore: false, nextCursor: null };
    };
    db.folders.findOwned = async (folderId, userId) =>
      folders.find((f) => f.id === folderId && f.user_id === userId) || null;
    db.folders.findOwnedInProject = async (folderId, projectId, userId) =>
      folders.find((f) => f.id === folderId && f.project_id === projectId && f.user_id === userId) || null;
    db.folders.countAssetsByFolder = async (projectId) => {
      const counts = {};
      for (const w of workflows) {
        if (w.project_id === projectId && w.folder_id) {
          counts[w.folder_id] = (counts[w.folder_id] || 0) + 1;
        }
      }
      return counts;
    };
    db.folders.countAssetsByFolderIds = async (folderIds, userId) => {
      const counts = {};
      for (const w of workflows) {
        if (w.folder_id && folderIds.includes(w.folder_id) && (!userId || w.user_id === userId)) {
          counts[w.folder_id] = (counts[w.folder_id] || 0) + 1;
        }
      }
      return counts;
    };

    db.assets.listPaginated = async ({ userId, projectId = null, folderId = undefined, folderIds = null, limit = 20 }) => {
      let list = workflows.filter((w) => w.user_id === userId && (!projectId || w.project_id === projectId));
      if (folderId === "none") {
        list = list.filter((w) => w.folder_id === null || w.folder_id === undefined);
      } else if (Array.isArray(folderIds)) {
        list = list.filter((w) => folderIds.includes(w.folder_id));
      } else if (folderId) {
        list = list.filter((w) => w.folder_id === folderId);
      }
      list.sort((a, b) => b.create_time.localeCompare(a.create_time));
      return { items: list.slice(0, limit), hasMore: list.length > limit, nextCursor: null };
    };

    db.assetMedia.findByAssetIds = async () => [];
  });

  afterEach(() => {
    Object.assign(db.projects, origProjects);
    Object.assign(db.folders, origFolders);
    Object.assign(db.assets, origAssets);
    Object.assign(db.assetMedia, origAssetMedia);
  });

  describe("/v1/assets & /v1/folders HTTP listing + ProjectReadService folder metadata", () => {
    it("GET /v1/assets filters by project_id, folder_id=none, folder_id=UUID, include_descendants=true, and rejects foreign scopes with 404", async () => {
      // Unfiled root assets (folder_id=none)
      const rRoot = await fetch(`${baseUrl}/v1/assets?project_id=${PROJ_A}&folder_id=none`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(rRoot.status, 200);
      const bRoot = await rRoot.json();
      assert.deepEqual(bRoot.data.map((a) => a.name), ["Root Asset 1"]);

      // Direct folder only
      const rDirect = await fetch(`${baseUrl}/v1/assets?project_id=${PROJ_A}&folder_id=${FOLDER_ROOT_1}`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(rDirect.status, 200);
      const bDirect = await rDirect.json();
      assert.deepEqual(bDirect.data.map((a) => a.name), ["In Root 1"]);

      // Folder subtree with include_descendants=true
      const rDesc = await fetch(
        `${baseUrl}/v1/assets?project_id=${PROJ_A}&folder_id=${FOLDER_ROOT_1}&include_descendants=true`,
        { headers: { Authorization: "Bearer token-user-A" } }
      );
      assert.equal(rDesc.status, 200);
      const bDesc = await rDesc.json();
      assert.deepEqual(bDesc.data.map((a) => a.name), ["In Sub 1", "In Root 1"]);

      // Foreign project_id -> 404
      const rForeignProj = await fetch(`${baseUrl}/v1/assets?project_id=${PROJ_B}`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(rForeignProj.status, 404);
      assert.equal((await rForeignProj.json()).error?.type, "not_found_error");

      // Foreign folder_id -> 404
      const rForeignFolder = await fetch(`${baseUrl}/v1/assets?folder_id=${FOLDER_FOREIGN}`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(rForeignFolder.status, 404);
      assert.equal((await rForeignFolder.json()).error?.type, "not_found_error");
    });

    it("GET /v1/folders?project_id=... returns folders with color and description in canonical { data, meta } envelope", async () => {
      const res = await fetch(`${baseUrl}/v1/folders?project_id=${PROJ_A}`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(Array.isArray(body.data));
      const scenes = body.data.find((f) => f.id === FOLDER_ROOT_1);
      assert.ok(scenes);
      assert.equal(scenes.name, "Scenes");
      assert.equal(scenes.color, "#3B82F6");
      assert.equal(scenes.description, "All creative scenes");
    });

    it("ProjectReadService.getProjectData returns folder_id/folderId on workflows and folders/collections with color and description", async () => {
      const origFrom = supabase.from;
      const origAdminFrom = supabaseAdmin.from;
      const mockFrom = (table) => {
        if (table === "media") {
          return {
            select: () => ({
              eq: () => ({
                order: async () => ({ data: [], error: null }),
              }),
            }),
          };
        }
        if (table === "element" || table === "characters") {
          return {
            select: () => ({
              in: async () => ({ data: [], error: null }),
              eq: async () => ({ data: [], error: null }),
            }),
          };
        }
        return origFrom?.call(supabase, table);
      };
      supabase.from = mockFrom;
      supabaseAdmin.from = mockFrom;

      db.assets.findByProject = async () => [
        {
          id: "wf-2",
          display_name: "In Root 1",
          folder_id: FOLDER_ROOT_1,
          workflow_type: "UPLOAD",
          create_time: "2026-10-07T11:05:00.000Z",
        },
        {
          id: "wf-1",
          display_name: "Root Asset 1",
          folder_id: null,
          workflow_type: "UPLOAD",
          create_time: "2026-10-07T11:00:00.000Z",
        },
      ];

      try {
        const result = await projectReadService.getProjectData({ projectId: PROJ_A, userId: "user-A" });
        const wfInFolder = result.workflows.find((w) => w.id === "wf-2");
        assert.ok(wfInFolder, "Expected wf-2");
        assert.equal(wfInFolder.folder_id, FOLDER_ROOT_1);
        assert.equal(wfInFolder.folderId, FOLDER_ROOT_1);
        assert.equal(wfInFolder.metadata?.folder_id, FOLDER_ROOT_1);

        assert.ok(Array.isArray(result.folders));
        const folder = result.folders.find((f) => f.id === FOLDER_ROOT_1);
        assert.ok(folder);
        assert.equal(folder.name, "Scenes");
        assert.equal(folder.color, "#3B82F6");
        assert.equal(folder.description, "All creative scenes");
      } finally {
        supabase.from = origFrom;
        supabaseAdmin.from = origAdminFrom;
      }
    });
  });
});

describe("T6: ProjectReadService dual compatibility DTOs (assets + workflows, version_number & parent_media_id)", () => {
    it("emits assets + workflows, trashedAssets + trashedWorkflows, source_type + workflow_type, source_asset_id, and version_number/parent_media_id on media items", async () => {
        const projectId = "11111111-1111-4111-8111-111111111111";
        const userId = "22222222-2222-4222-8222-222222222222";
        const assetId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const sourceAssetId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        const trashedAssetId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

        const service = new ProjectReadService({
            db: {
                projects: { findById: async () => ({ id: projectId, user_id: userId, project_name: "Versioned Studio" }) },
                assets: {
                    findByProject: async () => ({
                        active: [
                            {
                                id: assetId,
                                project_id: projectId,
                                display_name: "Relit Portrait",
                                source_type: "upload",
                                source_asset_id: sourceAssetId,
                                folder_id: null,
                                favorited: true,
                                metadata: { tag: "portrait" },
                                create_time: "2026-12-01T10:00:00.000Z",
                            },
                        ],
                        trashed: [
                            {
                                id: trashedAssetId,
                                project_id: projectId,
                                display_name: "Old Render",
                                source_type: "generation",
                                source_asset_id: null,
                                folder_id: null,
                                favorited: false,
                                metadata: {},
                                create_time: "2026-12-01T09:00:00.000Z",
                                deleted_at: "2026-12-02T12:00:00.000Z",
                            },
                        ],
                    }),
                },
                media: {
                    findByProjectAll: async () => [
                        {
                            id: "m-v1",
                            project_id: projectId,
                            url: "https://cdn.example.com/v1.png",
                            status: "success",
                            step_id: "upload",
                            media_type: "image",
                            metadata: { width: 1024, height: 1024 },
                            create_time: "2026-12-01T10:00:01.000Z",
                        },
                        {
                            id: "m-v2",
                            project_id: projectId,
                            url: "https://cdn.example.com/v2.png",
                            status: "success",
                            step_id: "relight",
                            media_type: "image",
                            metadata: { width: 1024, height: 1024 },
                            create_time: "2026-12-01T10:05:00.000Z",
                        },
                        {
                            id: "m-trashed",
                            project_id: projectId,
                            url: "https://cdn.example.com/trashed.png",
                            status: "success",
                            step_id: "image_generation",
                            media_type: "image",
                            metadata: { width: 1024, height: 1024 },
                            create_time: "2026-12-01T09:00:05.000Z",
                        },
                    ],
                },
                assetMedia: {
                    findRelationsByAssetIds: async () => [
                        {
                            id: "link-1",
                            asset_id: assetId,
                            media_id: "m-v1",
                            version_number: 1,
                            parent_media_id: null,
                            role: "original",
                            is_primary: false,
                            metadata: {},
                            created_at: "2026-12-01T10:00:01.000Z",
                        },
                        {
                            id: "link-2",
                            asset_id: assetId,
                            media_id: "m-v2",
                            version_number: 2,
                            parent_media_id: "m-v1",
                            role: "edit",
                            is_primary: true,
                            metadata: { light_type: "studio" },
                            created_at: "2026-12-01T10:05:00.000Z",
                        },
                        {
                            id: "link-3",
                            asset_id: trashedAssetId,
                            media_id: "m-trashed",
                            version_number: 1,
                            parent_media_id: null,
                            role: "output",
                            is_primary: true,
                            metadata: {},
                            created_at: "2026-12-01T09:00:05.000Z",
                        },
                    ],
                },
                characters: { findByProject: async () => [] },
                elements: { findByProject: async () => [] },
                folders: { listByProject: async () => [] },
            },
        });

        const data = await service.getProjectData({ projectId, userId });

        // Dual top-level compatibility fields
        assert.equal(data.assets.length, 1);
        assert.equal(data.workflows.length, 1);
        assert.equal(data.assets[0].id, assetId);
        assert.equal(data.assets[0].asset_id, assetId);
        assert.equal(data.assets[0].workflow_id, assetId);
        assert.equal(data.assets[0].source_type, "upload");
        assert.equal(data.assets[0].workflow_type, "UPLOAD");
        assert.equal(data.assets[0].source_asset_id, sourceAssetId);
        assert.equal(data.assets[0].primary_media_id, "m-v2");
        assert.equal(data.assets[0].metadata.tag, "portrait");

        // Dual trashed fields
        assert.equal(data.trashedAssets.length, 1);
        assert.equal(data.trashedWorkflows.length, 1);
        assert.equal(data.trashedAssets[0].asset_id, trashedAssetId);
        assert.equal(data.trashedAssets[0].source_type, "generation");
        assert.equal(data.trashedAssets[0].workflow_type, "GENERATION");

        // Version metadata on media items
        const v1 = data.media.find((m) => m.id === "m-v1");
        const v2 = data.media.find((m) => m.id === "m-v2");
        assert.equal(v1.asset_id, assetId);
        assert.equal(v1.workflow_id, assetId);
        assert.equal(v1.version_number, 1);
        assert.equal(v1.parent_media_id, null);
        assert.equal(v2.asset_id, assetId);
        assert.equal(v2.version_number, 2);
        assert.equal(v2.parent_media_id, "m-v1");
        assert.equal(v2.is_primary, true);
        assert.equal(v2.metadata.light_type, "studio");
    });

    it("T4 (#26): delegates Character sheet resolution and Element cover/media formatting to #media/tools while keeping versioned Assets primary selection untouched", async () => {
        const projectId = "11111111-1111-4111-8111-111111111111";
        const userId = "22222222-2222-4222-8222-222222222222";
        const assetId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const charMultiSheetId = "char-multi-sheet";
        const charDetailOnlyId = "char-detail-only";
        const elemWithCoverId = "elem-with-cover";
        const elemNoCoverId = "elem-no-cover";

        const service = new ProjectReadService({
            db: {
                projects: { findById: async () => ({ id: projectId, user_id: userId, project_name: "Black-Box Sync Project" }) },
                assets: {
                    findByProject: async () => ({
                        active: [
                            {
                                id: assetId,
                                project_id: projectId,
                                display_name: "Hero Asset",
                                source_type: "generation",
                                folder_id: null,
                                favorited: false,
                                metadata: {},
                                create_time: "2026-12-05T09:00:00.000Z",
                            },
                        ],
                        trashed: [],
                    }),
                },
                media: {
                    findByProjectAll: async () => [
                        { id: "m-asset-v1", project_id: projectId, url: "https://cdn.example.com/asset-v1.png", status: "success", step_id: "image_generation", create_time: "2026-12-05T09:00:00.000Z" },
                        { id: "m-asset-v2", project_id: projectId, url: "https://cdn.example.com/asset-v2.png", status: "success", step_id: "image_relight", create_time: "2026-12-05T09:05:00.000Z" },
                        { id: "m-sheet-old", project_id: projectId, url: "https://cdn.example.com/sheet-old.png", status: "success", step_id: "character_sheet", create_time: "2026-12-05T10:00:00.000Z" },
                        { id: "m-sheet-latest-ok", project_id: projectId, url: "https://cdn.example.com/sheet-latest-ok.png", status: "success", step_id: "character_sheet", create_time: "2026-12-05T10:10:00.000Z" },
                        { id: "m-sheet-newest-failed", project_id: projectId, url: null, status: "failed", error_message: "Provider timeout", step_id: "character_sheet", create_time: "2026-12-05T10:20:00.000Z" },
                        { id: "m-char-detail", project_id: projectId, url: "https://cdn.example.com/char-detail.png", status: "success", step_id: "upload", create_time: "2026-12-05T10:30:00.000Z" },
                        { id: "m-elem-img-1", project_id: projectId, url: "https://cdn.example.com/elem-1.png", status: "success", step_id: "upload", create_time: "2026-12-05T11:00:00.000Z" },
                        { id: "m-elem-img-2", project_id: projectId, url: "https://cdn.example.com/elem-2.png", status: "success", step_id: "upload", create_time: "2026-12-05T11:05:00.000Z" },
                        { id: "m-elem-nocover-1", project_id: projectId, url: "https://cdn.example.com/elem-nocover.png", status: "success", step_id: "upload", create_time: "2026-12-05T11:10:00.000Z" },
                    ],
                },
                assetMedia: {
                    findRelationsByAssetIds: async () => [
                        { id: "am-1", asset_id: assetId, media_id: "m-asset-v1", version_number: 1, parent_media_id: null, role: "output", is_primary: false, created_at: "2026-12-05T09:00:00.000Z" },
                        { id: "am-2", asset_id: assetId, media_id: "m-asset-v2", version_number: 2, parent_media_id: "m-asset-v1", role: "edit", is_primary: true, created_at: "2026-12-05T09:05:00.000Z" },
                    ],
                },
                characters: {
                    findByProject: async () => [
                        { id: charMultiSheetId, project_id: projectId, user_id: userId, name: "Kaelen" },
                        { id: charDetailOnlyId, project_id: projectId, user_id: userId, name: "Lyra" },
                    ],
                },
                characterMedia: {
                    findByCharacterIds: async () => [
                        { id: "cm-1", character_id: charMultiSheetId, media_id: "m-sheet-old", role: "sheet", created_at: "2026-12-05T10:00:00.000Z" },
                        { id: "cm-2", character_id: charMultiSheetId, media_id: "m-sheet-latest-ok", role: "sheet", created_at: "2026-12-05T10:10:00.000Z" },
                        { id: "cm-3", character_id: charMultiSheetId, media_id: "m-sheet-newest-failed", role: "sheet", created_at: "2026-12-05T10:20:00.000Z" },
                        { id: "cm-4", character_id: charMultiSheetId, media_id: "m-char-detail", role: "detail", created_at: "2026-12-05T10:30:00.000Z" },
                        { id: "cm-5", character_id: charDetailOnlyId, media_id: "m-char-detail", role: "detail", created_at: "2026-12-05T10:30:00.000Z" },
                    ],
                },
                elements: {
                    findByProject: async () => [
                        { id: elemWithCoverId, project_id: projectId, user_id: userId, name: "Crystal Orb", is_favorited: true },
                        { id: elemNoCoverId, project_id: projectId, user_id: userId, name: "Iron Shield", is_favorited: false },
                    ],
                },
                elementMedia: {
                    findByElementIds: async () => [
                        { id: "em-1", element_id: elemWithCoverId, media_id: "m-elem-img-1", is_cover: false, created_at: "2026-12-05T11:00:00.000Z" },
                        { id: "em-2", element_id: elemWithCoverId, media_id: "m-elem-img-2", is_cover: true, created_at: "2026-12-05T11:05:00.000Z" },
                        { id: "em-3", element_id: elemNoCoverId, media_id: "m-elem-nocover-1", is_cover: false, created_at: "2026-12-05T11:10:00.000Z" },
                    ],
                },
                folders: { listByProject: async () => [] },
            },
        });

        const data = await service.getProjectData({ projectId, userId });

        // 1. Character with multiple sheets picks latest non-failed sheet (ignores newer failed sheet and detail images)
        const kaelen = data.characters.find((c) => c.id === charMultiSheetId);
        assert.ok(kaelen);
        assert.equal(kaelen.sheet_media_id, "m-sheet-latest-ok");
        assert.equal(kaelen.sheetMediaId, "m-sheet-latest-ok");
        assert.equal(kaelen.sheet_media_url, "https://cdn.example.com/sheet-latest-ok.png");
        assert.equal(kaelen.sheetMediaUrl, "https://cdn.example.com/sheet-latest-ok.png");
        assert.equal("primary_media_id" in kaelen, false);
        assert.equal("primaryMediaId" in kaelen, false);
        assert.equal("primary_media_url" in kaelen, false);
        assert.equal("primaryMediaUrl" in kaelen, false);
        assert.equal(kaelen.media.length, 4);
        for (const item of kaelen.media) {
            assert.ok(item.role === "sheet" || item.role === "detail");
            assert.equal("is_primary" in item, false);
            assert.equal("isPrimary" in item, false);
        }

        // 2. Character with only detail images emits null sheet fields
        const lyra = data.characters.find((c) => c.id === charDetailOnlyId);
        assert.ok(lyra);
        assert.equal(lyra.sheet_media_id, null);
        assert.equal(lyra.sheetMediaId, null);
        assert.equal(lyra.sheet_media_url, null);
        assert.equal(lyra.sheetMediaUrl, null);
        assert.equal("primary_media_id" in lyra, false);

        // 3. Element with explicit cover emits cover_media_* and media[].is_cover with ZERO role / is_primary / primary_media_*
        const orb = data.elements.find((e) => e.id === elemWithCoverId);
        assert.ok(orb);
        assert.equal(orb.cover_media_id, "m-elem-img-2");
        assert.equal(orb.coverMediaId, "m-elem-img-2");
        assert.equal(orb.cover_media_url, "https://cdn.example.com/elem-2.png");
        assert.equal(orb.coverMediaUrl, "https://cdn.example.com/elem-2.png");
        assert.equal("primary_media_id" in orb, false);
        assert.equal("primaryMediaId" in orb, false);
        assert.equal("primary_media_url" in orb, false);
        assert.equal("primaryMediaUrl" in orb, false);
        assert.equal(orb.media.length, 2);
        assert.equal(orb.media[0].is_cover, false);
        assert.equal(orb.media[1].is_cover, true);
        for (const item of orb.media) {
            assert.equal("role" in item, false);
            assert.equal("mediaRole" in item, false);
            assert.equal("is_primary" in item, false);
            assert.equal("isPrimary" in item, false);
        }

        // 4. Element without any cover emits null cover fields (no fallback to first image)
        const shield = data.elements.find((e) => e.id === elemNoCoverId);
        assert.ok(shield);
        assert.equal(shield.cover_media_id, null);
        assert.equal(shield.coverMediaId, null);
        assert.equal(shield.cover_media_url, null);
        assert.equal(shield.coverMediaUrl, null);
        assert.equal(shield.media.length, 1);
        assert.equal(shield.media[0].is_cover, false);
        assert.equal("role" in shield.media[0], false);
        assert.equal("is_primary" in shield.media[0], false);

        // 5. Versioned Assets primary_media_id / is_primary / version_number / parent_media_id remain 100% intact
        assert.equal(data.assets.length, 1);
        assert.equal(data.assets[0].primary_media_id, "m-asset-v2");
        assert.equal(data.assets[0].primaryMediaId, "m-asset-v2");
        assert.deepEqual(data.media.map((m) => m.id), ["m-asset-v1", "m-asset-v2"]);
        const assetV1 = data.media.find((m) => m.id === "m-asset-v1");
        const assetV2 = data.media.find((m) => m.id === "m-asset-v2");
        assert.equal(assetV1.version_number, 1);
        assert.equal(assetV1.parent_media_id, null);
        assert.equal(assetV1.is_primary, false);
        assert.equal(assetV2.version_number, 2);
        assert.equal(assetV2.parent_media_id, "m-asset-v1");
        assert.equal(assetV2.is_primary, true);
    });

    it("Wave 1A: getProjectData hydrates off-project entity media via #media/tools, fail-softs partial query errors, and supports legacy repo mocks", async () => {
        const projectId = "11111111-1111-4111-8111-111111111111";
        const userId = "22222222-2222-4222-8222-222222222222";
        const charId = "char-offproj-1";
        const elemId = "elem-offproj-1";
        const assetId = "asset-wf-1";

        // 1. Off-project media hydration (not returned by findByProjectAll, resolved via findByIds)
        const serviceHydrate = new ProjectReadService({
            db: {
                projects: { findById: async () => ({ id: projectId, user_id: userId, project_name: "Off-Project Hydration" }) },
                assets: {
                    findByProject: async () => ({
                        active: [{ id: assetId, project_id: projectId, display_name: "Asset 1", source_type: "generation", create_time: "2026-12-06T09:00:00Z" }],
                        trashed: [],
                    }),
                },
                media: {
                    findByProjectAll: async () => [],
                    findByIds: async (ids) =>
                        ids.map((id) => ({
                            id,
                            project_id: "other-project",
                            url: `https://cdn.example.com/${id}.png`,
                            status: "success",
                            create_time: "2026-12-06T10:00:00Z",
                        })),
                },
                assetMedia: { findRelationsByAssetIds: async () => [] },
                characters: {
                    findByProjectOrWorkflowIds: async () => [
                        { id: charId, project_id: projectId, user_id: userId, name: "Legacy Char", is_primary: true },
                    ],
                },
                characterMedia: {
                    findByCharacterIds: async () => [
                        { id: "cm-off-1", character_id: charId, media_id: "m-off-char", role: "sheet", created_at: "2026-12-06T10:00:00Z" },
                    ],
                },
                elements: {
                    findByWorkflowIds: async (wfIds) =>
                        wfIds.includes(assetId)
                            ? [{ id: elemId, project_id: projectId, user_id: userId, name: "Legacy Elem", is_favorited: true, role: "legacy" }]
                            : [],
                },
                elementMedia: {
                    findByElementIds: async () => [
                        { id: "em-off-1", element_id: elemId, media_id: "m-off-elem", is_cover: true, created_at: "2026-12-06T10:00:00Z" },
                    ],
                },
                folders: { listByProject: async () => [] },
            },
        });

        const hydrated = await serviceHydrate.getProjectData({ projectId, userId });
        assert.equal(hydrated.characters.length, 1);
        assert.equal(hydrated.characters[0].sheet_media_id, "m-off-char");
        assert.equal(hydrated.characters[0].sheet_media_url, "https://cdn.example.com/m-off-char.png");
        assert.equal("is_primary" in hydrated.characters[0], false);
        assert.equal(hydrated.elements.length, 1);
        assert.equal(hydrated.elements[0].cover_media_id, "m-off-elem");
        assert.equal(hydrated.elements[0].cover_media_url, "https://cdn.example.com/m-off-elem.png");
        assert.equal("role" in hydrated.elements[0], false);
        assert.equal("is_primary" in hydrated.elements[0], false);

        // 2. Fail-soft partial errors: failing character & element queries return [] without breaking project read
        const serviceFailSoft = new ProjectReadService({
            db: {
                projects: { findById: async () => ({ id: projectId, user_id: userId, project_name: "Fail Soft Project" }) },
                assets: {
                    findByProject: async () => ({
                        active: [{ id: assetId, project_id: projectId, display_name: "Asset 1", source_type: "upload", create_time: "2026-12-06T09:00:00Z" }],
                        trashed: [],
                    }),
                },
                media: { findByProjectAll: async () => [] },
                assetMedia: { findRelationsByAssetIds: async () => [] },
                characters: {
                    findByProject: async () => {
                        throw new Error("Transient characters DB timeout");
                    },
                },
                elements: {
                    findByProject: async () => {
                        throw new Error("Transient elements DB timeout");
                    },
                },
                folders: { listByProject: async () => [] },
            },
        });

        const partial = await serviceFailSoft.getProjectData({ projectId, userId });
        assert.equal(partial.projectName, "Fail Soft Project");
        assert.equal(partial.assets.length, 1);
        assert.deepEqual(partial.characters, []);
        assert.deepEqual(partial.elements, []);
    });

    it("Wave 1A: getWorkflowByMedia delegates asset hydration to #media/tools getAssetById while preserving { asset, workflow, items } and legacy mocks", async () => {
        const assetId = "asset-hydrated-1";
        const mediaId = "media-hydrated-1";

        const service = new ProjectReadService({
            db: {
                media: {
                    findOwnerByMediaId: async () => "user-1",
                    findById: async (id) => ({
                        id,
                        project_id: "proj-1",
                        url: "https://cdn.example.com/hydrated.png",
                        status: "success",
                        width: 1024,
                        height: 1024,
                    }),
                },
                assetMedia: {
                    findByMedia: async () => [{ asset_id: assetId, media_id: mediaId, role: "output", is_primary: true }],
                    findByAsset: async () => [{ asset_id: assetId, media_id: mediaId, role: "output", is_primary: true, version_number: 1 }],
                },
                assets: {
                    findById: async () => ({
                        id: assetId,
                        project_id: "proj-1",
                        user_id: "user-1",
                        display_name: "Hydrated Asset",
                        source_type: "generation",
                    }),
                },
            },
        });

        const res = await service.getWorkflowByMedia({ mediaId, userId: "user-1" });
        assert.ok(res.workflow);
        assert.equal(res.asset, res.workflow);
        assert.equal(res.workflow.id, assetId);
        assert.equal(res.workflow.primary_media_id, mediaId);
        assert.equal(res.workflow.primary_media_url, "https://cdn.example.com/hydrated.png");
        assert.equal(res.items.length, 1);
        assert.equal(res.items[0].id, mediaId);
        assert.equal(res.items[0].url, "https://cdn.example.com/hydrated.png");
        assert.equal(res.items[0].is_primary, true);

        // Legacy mock compatibility (getWorkflow + findByWorkflow)
        const legacyService = new ProjectReadService({
            db: {
                media: { findOwnerByMediaId: async () => "user-1" },
                workflowMedia: {
                    findByMedia: async () => [{ workflow_id: "wf-legacy-1", media_id: "m-legacy-1" }],
                    findByWorkflow: async () => [{ id: "m-legacy-1", url: "https://cdn.example.com/legacy.png", status: "success", is_primary: true }],
                },
                workflows: {
                    getWorkflow: async (id) => ({ id, project_id: "proj-1", display_name: "Legacy WF" }),
                },
            },
        });

        const legacyRes = await legacyService.getWorkflowByMedia({ mediaId: "m-legacy-1", userId: "user-1" });
        assert.equal(legacyRes.workflow.id, "wf-legacy-1");
        assert.equal(legacyRes.items.length, 1);
        assert.equal(legacyRes.items[0].id, "m-legacy-1");
    });
});
}
