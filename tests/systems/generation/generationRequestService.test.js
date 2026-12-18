import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { GenerationRequestService } from "#generation/tools";
import { AppError } from "#shared";
import { redisConnection, workerRedisConnection, rateLimitRedisConnection } from "#shared/redis";
import express from "express";
import http from "node:http";
import { requireAuth } from "#identity/tools";
import v1Router from "../../../src/api/v1/routes.js";
import { db, walletService, workflowDispatcher, folderService, assetService } from "../../../src/container.js";
import { createWorkflowEngine } from "#workflow-engine/tools";
import { supabase } from "#shared/db/supabase.js";
import { CharacterGenerationService } from "../../../src/systems/media/internal/characters/services/CharacterGenerationService.js";
import { generateImage } from "../../../src/systems/generation/internal/controllers/imageController.js";
import { generateVideo } from "../../../src/systems/generation/internal/controllers/videoController.js";

// ─── Source: generationRequestService.test.js ───
{
describe("GenerationRequestService unit tests", () => {
    it("successfully creates workflow, single media placeholder, and dispatches to executionEngine", async () => {
        const createdWorkflows = [];
        const createdMedia = [];
        const linkedWorkflows = [];
        let enqueuedPayload = null;

        const mockDb = {
            assets: {
                createAsset: async (wf) => {
                    createdWorkflows.push(wf);
                    return wf;
                },
            },
            media: {
                createMedia: async (m) => {
                    createdMedia.push(m);
                    return m;
                },
                updateMedia: async () => {},
            },
            assetMedia: {
                linkMedia: async (link) => {
                    linkedWorkflows.push(link);
                },
            },
        };

        const mockExecutionEngine = {
            dispatch: async (args) => {
                enqueuedPayload = args;
                return {
                    jobId: "job-img-999",
                    executionId: args.executionId,
                    cost: { totalCredits: 5 },
                };
            },
        };

        const mockFolderService = {
            validateAndAssertUsable: async (folderId) => folderId,
        };

        const service = new GenerationRequestService({
            db: mockDb,
            workflowDispatcher: mockExecutionEngine,
            folderService: mockFolderService,
            assertOwns: async () => true,
            assertOwnsAny: async () => true,
        });

        const result = await service.requestGeneration({
            userId: "user-1",
            mediaType: "image",
            stepId: "image_generation",
            useCaseId: "image-generation-v3",
            prompt: "A beautiful cinematic landscape",
            model: "nanobana_pro",
            projectId: "proj-123",
            folderId: "folder-abc",
            references: ["wf-ref-1"],
            parameters: { aspect_ratio: "16:9" },
            mediaMeta: { width: 1920, height: 1080, aspect_ratio: "16:9" },
            defaultMessages: {
                started: "Image generation started.",
                addCredits: "Add credits to generate your image.",
            },
        });

        assert.equal(result.ok, true);
        assert.equal(result.status, "processing");
        assert.equal(result.needsCredits, false);
        assert.equal(result.cost, 5);
        assert.equal(result.taskId, "job-img-999");
        assert.equal(createdWorkflows.length, 1);
        assert.equal(createdWorkflows[0].display_name, "A beautiful cinematic landscape");
        assert.equal(createdWorkflows[0].folder_id, "folder-abc");
        assert.equal(createdMedia.length, 1);
        assert.equal(createdMedia[0].step_id, "image_generation");
        assert.equal(enqueuedPayload.useCaseId, "image-generation-v3");
        assert.equal(enqueuedPayload.userId, "user-1");
    });

    it("handles INSUFFICIENT_CREDITS and INSUFFICIENT_FUNDS (H10) gracefully without throwing, marking media as saved", async () => {
        for (const errCode of ["INSUFFICIENT_CREDITS", "INSUFFICIENT_FUNDS"]) {
            const updatedMedia = [];
            const mockDb = {
                assets: {
                    createAsset: async (wf) => wf,
                },
                media: {
                    createMedia: async (m) => m,
                    updateMedia: async (id, patch) => {
                        updatedMedia.push({ id, ...patch });
                    },
                },
                assetMedia: {
                    linkMedia: async () => {},
                },
            };

            const mockExecutionEngine = {
                dispatch: async () => {
                    const err = new Error("User does not have enough credits");
                    err.code = errCode;
                    throw err;
                },
            };

            const mockFolderService = {
                validateAndAssertUsable: async () => null,
            };

            const service = new GenerationRequestService({
                db: mockDb,
                workflowDispatcher: mockExecutionEngine,
                folderService: mockFolderService,
                assertOwns: async () => true,
                assertOwnsAny: async () => true,
            });

            const result = await service.requestGeneration({
                userId: "user-1",
                mediaType: "video",
                stepId: "video_generation",
                useCaseId: "video-generation-v3",
                prompt: "A cinematic slow motion scene",
                model: "seedance_2_5",
                projectId: "proj-123",
                folderId: null,
                references: [],
                parameters: {},
                mediaMeta: { width: 1920, height: 1080, aspect_ratio: "16:9" },
                defaultMessages: {
                    started: "Video generation started.",
                    addCredits: "Add credits to generate your video.",
                },
            });

            assert.equal(result.ok, true, `${errCode} must return ok: true`);
            assert.equal(result.status, "saved", `${errCode} must return status: 'saved'`);
            assert.equal(result.needsCredits, true, `${errCode} must return needsCredits: true`);
            assert.equal(result.message, "User does not have enough credits");
            assert.equal(updatedMedia.length, 1);
            assert.equal(updatedMedia[0].status, "saved");
        }
    });

    it("handles QUEUE_DISPATCH_FAILED by marking media as failed and throwing 503 error", async () => {
        const updatedMedia = [];
        const mockDb = {
            assets: {
                createAsset: async (wf) => wf,
            },
            media: {
                createMedia: async (m) => m,
                updateMedia: async (id, patch) => {
                    updatedMedia.push({ id, ...patch });
                },
            },
            assetMedia: {
                linkMedia: async () => {},
            },
        };

        const mockExecutionEngine = {
            dispatch: async () => {
                const err = new Error("Redis cluster unreachable");
                err.code = "QUEUE_DISPATCH_FAILED";
                throw err;
            },
        };

        const mockFolderService = {
            validateAndAssertUsable: async () => null,
        };

        const service = new GenerationRequestService({
            db: mockDb,
            workflowDispatcher: mockExecutionEngine,
            folderService: mockFolderService,
            assertOwns: async () => true,
            assertOwnsAny: async () => true,
        });

        await assert.rejects(
            async () => {
                await service.requestGeneration({
                    userId: "user-1",
                    mediaType: "image",
                    stepId: "image_generation",
                    useCaseId: "image-generation-v3",
                    prompt: "A neon cityscape",
                    model: "nanobana_pro",
                    projectId: "proj-123",
                    folderId: null,
                    references: [],
                    parameters: {},
                    mediaMeta: { width: 1024, height: 1024, aspect_ratio: "1:1" },
                });
            },
            (err) => {
                assert.equal(err.statusCode, 503);
                assert.equal(err.code, "QUEUE_DISPATCH_FAILED");
                assert.equal(updatedMedia.length, 1);
                assert.equal(updatedMedia[0].status, "failed");
                return true;
            }
        );
    });

    it("P1-1: collapses workflow + media placeholder + workflow_media link into a single create_generation_placeholder_atomic RPC hop", async () => {
        const rpcCalls = [];
        let fallbackWorkflowCalled = false;
        let fallbackMediaCalled = false;
        let fallbackLinkCalled = false;
        let launchedArgs = null;

        const mockDb = {
            rpc: async (fnName, params) => {
                rpcCalls.push({ fnName, params });
                assert.ok(
                    fnName === "create_asset_placeholder_atomic" || fnName === "create_generation_placeholder_atomic",
                    `Expected atomic placeholder RPC, got ${fnName}`
                );
                const resolvedId = params.p_asset_id || params.p_workflow_id;
                return {
                    data: {
                        asset_id: resolvedId,
                        workflow_id: resolvedId,
                        media_id: params.p_media_id,
                        role: params.p_role,
                    },
                    error: null,
                };
            },
            assets: {
                createAsset: async () => {
                    fallbackWorkflowCalled = true;
                    throw new Error("Should not call multi-step createAsset when atomic RPC succeeds");
                },
            },
            media: {
                createMedia: async () => {
                    fallbackMediaCalled = true;
                    throw new Error("Should not call multi-step createMedia when atomic RPC succeeds");
                },
                updateMedia: async () => {},
            },
            assetMedia: {
                linkMedia: async () => {
                    fallbackLinkCalled = true;
                    throw new Error("Should not call multi-step linkMedia when atomic RPC succeeds");
                },
            },
        };

        const mockExecutionEngine = {
            dispatch: async (args) => {
                launchedArgs = args;
                return { jobId: "job-vid-atomic", executionId: args.executionId, cost: { totalCredits: 10 } };
            },
        };

        const service = new GenerationRequestService({
            db: mockDb,
            workflowDispatcher: mockExecutionEngine,
            folderService: { validateAndAssertUsable: async (fid) => fid },
            assertOwns: async () => true,
            assertOwnsAny: async () => true,
        });

        const result = await service.requestGeneration({
            userId: "user-atomic-1",
            mediaType: "video",
            stepId: "video_generation",
            useCaseId: "video-generation-v3",
            prompt: "Cinematic ocean waves at sunset",
            model: "seedance_2_5",
            projectId: "proj-atomic-1",
            folderId: "folder-atomic-1",
            references: [],
            parameters: {},
            mediaMeta: { width: 1280, height: 720, aspect_ratio: "16:9" },
        });

        assert.equal(result.ok, true);
        assert.equal(result.status, "processing");
        assert.equal(rpcCalls.length, 1);
        assert.equal(rpcCalls[0].params.p_project_id, "proj-atomic-1");
        assert.equal(rpcCalls[0].params.p_user_id, "user-atomic-1");
        assert.equal(rpcCalls[0].params.p_folder_id, "folder-atomic-1");
        assert.equal(rpcCalls[0].params.p_step_id, "video_generation");
        assert.ok(
            rpcCalls[0].params.p_source_type === "generation" || rpcCalls[0].params.p_workflow_type === "GENERATION",
            "Expected generation source/workflow type"
        );
        assert.equal(rpcCalls[0].params.p_role, "output");
        assert.equal(rpcCalls[0].params.p_width, 1280);
        assert.equal(rpcCalls[0].params.p_height, 720);
        assert.equal(rpcCalls[0].params.p_generation_config.model, "seedance_2_5");
        assert.equal(fallbackWorkflowCalled, false);
        assert.equal(fallbackMediaCalled, false);
        assert.equal(fallbackLinkCalled, false);
        assert.equal(launchedArgs.serverContext.assetId, result.assetId);
        assert.equal(launchedArgs.serverContext.assetId, result.workflowId);
        assert.equal(launchedArgs.serverContext.workflowId, undefined);
        assert.deepEqual(launchedArgs.serverContext.mediaIds, [result.mediaId]);
    });

    it("P1-1: gracefully falls back to multi-step persistence when create_generation_placeholder_atomic returns PGRST202", async () => {
        let rpcAttempts = 0;
        let createdWorkflow = null;
        let createdMedia = null;
        let linked = null;

        const mockDb = {
            rpc: async () => {
                rpcAttempts++;
                return { data: null, error: { code: "PGRST202", message: "function not found in schema cache" } };
            },
            assets: {
                createAsset: async (wf) => {
                    createdWorkflow = wf;
                    return wf;
                },
            },
            media: {
                createMedia: async (m) => {
                    createdMedia = m;
                    return m;
                },
                updateMedia: async () => {},
            },
            assetMedia: {
                linkMedia: async (link) => {
                    linked = link;
                    return link;
                },
            },
        };

        const service = new GenerationRequestService({
            db: mockDb,
            workflowDispatcher: {
                dispatch: async (args) => ({ jobId: "job-fb", executionId: args.executionId, cost: { totalCredits: 5 } }),
            },
            folderService: { validateAndAssertUsable: async () => null },
            assertOwns: async () => true,
            assertOwnsAny: async () => true,
        });

        const result = await service.requestGeneration({
            userId: "user-fb-1",
            mediaType: "image",
            stepId: "image_generation",
            useCaseId: "image-generation-v3",
            prompt: "Fallback mountain",
            model: "nanobana_pro",
            projectId: "proj-fb-1",
            folderId: null,
            parameters: {},
            mediaMeta: { width: 1024, height: 1024, aspect_ratio: "1:1" },
        });

        assert.equal(result.ok, true);
        assert.equal(rpcAttempts, 1);
        assert.ok(createdWorkflow);
        assert.ok(createdMedia);
        assert.ok(linked);
    });

    it("enforces 1x fail-fast ownership gate (project, references, MEDIA_PARAM_KEYS, inline tags), resolves default video 16:9 mediaMeta, and forwards verify_ownership: false", async () => {
        const ownershipCalls = [];
        let createdCount = 0;
        let launchedArgs = null;

        const mockDb = {
            assets: {
                createAsset: async (wf) => {
                    createdCount += 1;
                    return wf;
                },
            },
            media: {
                createMedia: async (m) => {
                    createdCount += 1;
                    return m;
                },
                updateMedia: async () => {},
            },
            assetMedia: { linkMedia: async () => {} },
        };

        const service = new GenerationRequestService({
            db: mockDb,
            workflowDispatcher: {
                dispatch: async (args) => {
                    launchedArgs = args;
                    return { jobId: "job-own-1", executionId: args.executionId, cost: { totalCredits: 10 } };
                },
            },
            folderService: { validateAndAssertUsable: async () => null },
            assertOwns: async (type, id, uid) => {
                ownershipCalls.push({ fn: "assertOwns", type, id, uid });
                if (id === "proj-foreign") throw new AppError("Project not found", 404);
                return { id };
            },
            assertOwnsAny: async (types, id, uid) => {
                ownershipCalls.push({ fn: "assertOwnsAny", types, id, uid });
                if (id === "char-foreign") throw new AppError("Reference not found", 404);
                return { id };
            },
        });

        // 1. Foreign inline <character:id> fails fast BEFORE placeholder creation
        await assert.rejects(
            () =>
                service.requestGeneration({
                    userId: "user-1",
                    mediaType: "image",
                    body: {
                        prompt: "Portrait of <character:char-foreign> in neon rain",
                        model: "nanobana_pro",
                        project_id: "proj-1",
                    },
                }),
            (err) => err.statusCode === 404
        );
        assert.equal(createdCount, 0, "must not create placeholders when inline entity ownership fails");
        assert.equal(launchedArgs, null, "must not launch job when inline entity ownership fails");

        // 2. Raw URL in nested parameters fails fast with 400 DIRECT_URL_NOT_ALLOWED
        await assert.rejects(
            () =>
                service.requestGeneration({
                    userId: "user-1",
                    mediaType: "image",
                    body: {
                        prompt: "A forest",
                        model: "nanobana_pro",
                        project_id: "proj-1",
                        parameters: { images: ["https://evil.example/img.png"] },
                    },
                }),
            (err) => err.statusCode === 400 && err.code === "DIRECT_URL_NOT_ALLOWED"
        );
        assert.equal(createdCount, 0);

        // 3. Valid video request resolves default 16:9 aspect ratio, verifies each ID once, and sets verify_ownership: false
        ownershipCalls.length = 0;
        const result = await service.requestGeneration({
            userId: "user-1",
            mediaType: "video",
            body: {
                prompt: "Soaring eagle with <character:char-1> and <element:elem-1>",
                model: "seedance_2_5",
                project_id: "proj-1",
                references: ["wf-ref-1", "wf-ref-1"],
                parameters: { input_image: "media-in-1" },
            },
        });

        assert.equal(result.ok, true);
        assert.ok(launchedArgs);
        assert.equal(launchedArgs.input.aspect_ratio, "16:9");
        assert.equal(launchedArgs.input.verify_ownership, false);
        assert.deepEqual(
            ownershipCalls.map((c) => `${c.fn}:${c.type || c.types.join("|")}:${c.id}`),
            [
                "assertOwns:project:proj-1",
                "assertOwnsAny:asset|character|element|media:wf-ref-1",
                "assertOwnsAny:character|asset:char-1",
                "assertOwnsAny:element|asset:elem-1",
                "assertOwnsAny:asset|media:media-in-1",
            ]
        );
    });

    it("T7: resolves and persists source_asset_id lineage on derived generation (Image-to-Video) and keeps serverContext.assetId distinct from DAG workflowId", async () => {
        const placeholderCalls = [];
        let dispatchedArgs = null;

        const mockDb = {
            assets: {
                findById: async (id) => (id === "asset-img-source-1" ? { id: "asset-img-source-1", project_id: "proj-1", source_type: "generation" } : null),
            },
            workflows: {
                findById: async (id) => (id === "asset-img-source-1" ? { id: "asset-img-source-1", project_id: "proj-1", source_type: "generation" } : null),
            },
            assetMedia: {
                findByMedia: async () => [],
            },
            media: {
                updateMedia: async () => {},
            },
        };

        const service = new GenerationRequestService({
            db: mockDb,
            workflowDispatcher: {
                dispatch: async (args) => {
                    dispatchedArgs = args;
                    return { jobId: "job-i2v-1", executionId: args.executionId, cost: { totalCredits: 10 } };
                },
            },
            folderService: { validateAndAssertUsable: async (id) => id },
            assertOwns: async () => true,
            assertOwnsAny: async () => true,
            createPlaceholder: async (_db, params) => {
                placeholderCalls.push(params);
                return {
                    assetId: params.assetId,
                    workflowId: params.workflowId,
                    mediaId: params.mediaId,
                    sourceAssetId: params.sourceAssetId ?? null,
                    versionNumber: 1,
                    atomic: true,
                };
            },
        });

        const result = await service.requestGeneration({
            userId: "user-1",
            mediaType: "video",
            body: {
                prompt: "Camera slowly pans across the portrait",
                model: "seedance_2_5",
                project_id: "proj-1",
                parameters: { input_image: "asset-img-source-1" },
            },
        });

        assert.equal(result.ok, true);
        assert.equal(result.assetId, result.workflowId);
        assert.equal(result.sourceAssetId, "asset-img-source-1");
        assert.equal(result.asset.source_type, "generation");
        assert.equal(result.asset.source_asset_id, "asset-img-source-1");
        assert.equal(result.workflow.workflow_type, "GENERATION");
        assert.equal(placeholderCalls.length, 1);
        assert.equal(placeholderCalls[0].sourceType, "generation");
        assert.equal(placeholderCalls[0].sourceAssetId, "asset-img-source-1");
        assert.equal(dispatchedArgs.useCaseId, "video-generation-v3");
        assert.equal(dispatchedArgs.serverContext.assetId, result.assetId);
        assert.equal(dispatchedArgs.serverContext.workflowId, undefined);
        assert.equal(dispatchedArgs.input.serverAssetId, result.assetId);
        assert.equal(dispatchedArgs.input.asset_id, result.assetId);
    });

    it("T7: requestImageEdit accepts asset_id, passes role:'edit' + parentMediaId to appendMediaToAsset, and returns versionNumber + dual compat fields", async () => {
        const appendCalls = [];
        let dispatchedArgs = null;

        const mockDb = {
            assets: {
                findById: async (id) => ({
                    id,
                    project_id: "proj-edit-1",
                    user_id: "user-1",
                    source_type: "upload",
                    workflow_type: "UPLOAD",
                }),
            },
            assetMedia: {
                getPrimaryMedia: async () => ({
                    id: "media-v1-orig",
                    url: "https://cdn.example.com/v1.png",
                    status: "success",
                    width: 1024,
                    height: 1024,
                    generation_config: { aspect_ratio: "1:1" },
                }),
            },
            trash: { getTrashedWorkflowIdSet: async () => new Set() },
            media: { updateMedia: async () => {} },
        };

        const service = new GenerationRequestService({
            db: mockDb,
            workflowDispatcher: {
                dispatch: async (args) => {
                    dispatchedArgs = args;
                    return { jobId: "job-edit-v2", executionId: args.executionId, cost: { totalCredits: 5 } };
                },
            },
            folderService: {},
            assertOwns: async (type, id) => {
                assert.equal(type, "asset");
                return { id, project_id: "proj-edit-1", user_id: "user-1", source_type: "upload" };
            },
            assertOwnsAny: async () => true,
            appendMedia: async (_db, params) => {
                appendCalls.push(params);
                return {
                    id: params.mediaData.id,
                    media_id: params.mediaData.id,
                    version_number: 2,
                    parent_media_id: params.parentMediaId,
                    role: params.role,
                };
            },
        });

        const res = await service.requestImageEdit({
            userId: "user-1",
            editType: "relight",
            body: {
                asset_id: "asset-edit-target-1",
                light_type: "soft",
                brightness: 75,
            },
        });

        assert.equal(res.ok, true);
        assert.equal(res.assetId, "asset-edit-target-1");
        assert.equal(res.workflowId, "asset-edit-target-1");
        assert.equal(res.sourceMediaId, "media-v1-orig");
        assert.equal(res.parentMediaId, "media-v1-orig");
        assert.equal(res.versionNumber, 2);
        assert.equal(res.asset.source_type, "upload");
        assert.equal(res.workflow.workflow_type, "UPLOAD");

        assert.equal(appendCalls.length, 1);
        assert.equal(appendCalls[0].assetId, "asset-edit-target-1");
        assert.equal(appendCalls[0].role, "edit");
        assert.equal(appendCalls[0].parentMediaId, "media-v1-orig");
        assert.equal(appendCalls[0].setAsPrimary, true);

        assert.equal(dispatchedArgs.useCaseId, "image-relight-v3");
        assert.equal(dispatchedArgs.serverContext.assetId, "asset-edit-target-1");
        assert.equal(dispatchedArgs.serverContext.workflowId, undefined);
        assert.equal(dispatchedArgs.input.serverAssetId, "asset-edit-target-1");
    });

    it("rejects systemOnly models (gemini_2_0_flash) and cross-task models (topaz_upscale_video_creative, ads_studio) at intake before creating placeholders", async () => {
        let createdCount = 0;
        let dispatchedCount = 0;
        const service = new GenerationRequestService({
            db: {
                assets: {
                    createAsset: async (w) => {
                        createdCount++;
                        return w;
                    },
                },
                media: {
                    createMedia: async (m) => {
                        createdCount++;
                        return m;
                    },
                    updateMedia: async () => {},
                },
                assetMedia: { linkMedia: async () => {} },
            },
            workflowDispatcher: {
                dispatch: async () => {
                    dispatchedCount++;
                    return { jobId: "job-should-not-run", executionId: "exec-1" };
                },
            },
            folderService: { validateAndAssertUsable: async () => null },
            assertOwns: async () => true,
            assertOwnsAny: async () => true,
        });

        // 1. systemOnly LLM model rejected on standard image generation
        await assert.rejects(
            () =>
                service.requestGeneration({
                    userId: "user-1",
                    mediaType: "image",
                    body: {
                        prompt: "A skyline at dusk",
                        model: "gemini_2_0_flash",
                        project_id: "proj-1",
                    },
                }),
            (err) => err.statusCode === 404
        );

        // 2. video_upscale model rejected on standard video generation
        await assert.rejects(
            () =>
                service.requestGeneration({
                    userId: "user-1",
                    mediaType: "video",
                    body: {
                        prompt: "Upscale this video",
                        model: "topaz_upscale_video_creative",
                        project_id: "proj-1",
                        parameters: { input_video: "wf-vid-1" },
                    },
                }),
            (err) => err.statusCode === 400 && err.code === "MODEL_TASK_MISMATCH"
        );

        // 3. ads_studio model rejected on standard image generation
        await assert.rejects(
            () =>
                service.requestGeneration({
                    userId: "user-1",
                    mediaType: "image",
                    body: {
                        prompt: "Ad banner",
                        model: "ads_studio",
                        project_id: "proj-1",
                    },
                }),
            (err) => err.statusCode === 400 && err.code === "MODEL_TASK_MISMATCH"
        );

        assert.equal(createdCount, 0, "Rejected intake requests must create 0 DB placeholders");
        assert.equal(dispatchedCount, 0, "Rejected intake requests must never dispatch jobs");
    });

    it("verifies ownership for audio_urls (and reference_video) and strips client batch_size before schema validation and dispatch", async () => {
        const ownershipCalls = [];
        let dispatchedArgs = null;
        let createdCount = 0;

        const makeService = (assertOwnsAnyImpl) =>
            new GenerationRequestService({
                db: {
                    assets: {
                        createAsset: async (w) => {
                            createdCount++;
                            return w;
                        },
                    },
                    media: {
                        createMedia: async (m) => {
                            createdCount++;
                            return m;
                        },
                        updateMedia: async () => {},
                    },
                    assetMedia: { linkMedia: async () => {} },
                },
                workflowDispatcher: {
                    dispatch: async (args) => {
                        dispatchedArgs = args;
                        return { jobId: "job-guard-1", executionId: args.executionId, cost: { totalCredits: 10 } };
                    },
                },
                folderService: { validateAndAssertUsable: async () => null },
                assertOwns: async (type, id) => {
                    ownershipCalls.push({ fn: "assertOwns", type, id });
                    return true;
                },
                assertOwnsAny: assertOwnsAnyImpl,
            });

        // 1. Foreign audio_urls ID fails ownership check fail-fast before creating placeholders
        const rejectingService = makeService(async (types, id) => {
            ownershipCalls.push({ fn: "assertOwnsAny", types, id });
            if (id === "wf-foreign-audio") {
                throw new AppError("Forbidden audio asset", 403, { code: "FORBIDDEN" });
            }
            return true;
        });

        await assert.rejects(
            () =>
                rejectingService.requestGeneration({
                    userId: "user-1",
                    mediaType: "video",
                    body: {
                        prompt: "Music video clip",
                        model: "wan_3_0",
                        project_id: "proj-1",
                        parameters: {
                            audio_urls: ["wf-owned-audio", "wf-foreign-audio"],
                        },
                    },
                }),
            (err) => err.statusCode === 403
        );
        assert.equal(createdCount, 0, "Foreign audio_urls must fail before placeholder creation");
        assert.ok(
            ownershipCalls.some((c) => c.fn === "assertOwnsAny" && c.id === "wf-owned-audio"),
            "Must verify ownership for first audio_urls entry"
        );
        assert.ok(
            ownershipCalls.some((c) => c.fn === "assertOwnsAny" && c.id === "wf-foreign-audio"),
            "Must verify ownership for foreign audio_urls entry"
        );

        // 2. Owned audio_urls passes ownership check and client batch_size is stripped before validation & dispatch
        ownershipCalls.length = 0;
        const allowingService = makeService(async (types, id) => {
            ownershipCalls.push({ fn: "assertOwnsAny", types, id });
            return true;
        });

        const res = await allowingService.requestGeneration({
            userId: "user-1",
            mediaType: "video",
            body: {
                prompt: "Music video with owned audio",
                model: "wan_3_0",
                project_id: "proj-1",
                parameters: {
                    audio_urls: ["wf-owned-audio-1"],
                    batch_size: 4,
                    output_count: 3,
                },
            },
        });

        assert.equal(res.ok, true);
        assert.ok(
            ownershipCalls.some((c) => c.fn === "assertOwnsAny" && c.id === "wf-owned-audio-1"),
            "audio_urls ID must be verified via assertOwnsAny"
        );
        assert.ok(dispatchedArgs, "Valid request must dispatch workflow");
        assert.equal(
            "batch_size" in dispatchedArgs.input.parameters,
            false,
            "Client batch_size must be stripped before dispatch"
        );
        assert.equal(
            "output_count" in dispatchedArgs.input.parameters,
            false,
            "Client output_count must be stripped before dispatch"
        );
        assert.deepEqual(dispatchedArgs.input.parameters.audio_urls, ["wf-owned-audio-1"]);
    });

    it("delegates asset lookup and non-bricking primary fallback to #media/tools getAssetById and getAssetPrimaryMedia without calling db.media.findByWorkflow", async () => {
        let legacyMediaFindByWorkflowCalled = false;
        let findByAssetCalls = 0;

        const validOriginal = {
            id: "media-orig-tools-1",
            url: "https://cdn.example.com/assets/asset-tools-1/orig.png",
            status: "success",
            role: "output",
            width: 1280,
            height: 720,
            generation_config: { aspect_ratio: "16:9" },
        };
        const newerNonParent = {
            id: "media-other-tools-2",
            url: "https://cdn.example.com/assets/asset-tools-1/other.png",
            status: "success",
            role: "output",
            width: 1024,
            height: 1024,
        };
        // Only parent_media_id (no generation_config.source_media_id) — proves #media/tools getAssetPrimaryMedia lineage fallback runs
        const failedPrimary = {
            id: "media-failed-tools-3",
            url: null,
            status: "failed",
            role: "edit",
            is_primary: true,
            parent_media_id: "media-orig-tools-1",
        };

        const mockDb = {
            assets: {
                findById: async (id) =>
                    id === "asset-tools-1"
                        ? { id: "asset-tools-1", project_id: "proj-tools-1", user_id: "user-1", source_type: "generation" }
                        : null,
            },
            assetMedia: {
                getPrimaryMedia: async () => failedPrimary,
                findByAsset: async () => {
                    findByAssetCalls += 1;
                    return [validOriginal, newerNonParent, failedPrimary];
                },
                findByMedia: async () => [],
            },
            media: {
                findById: async (id) =>
                    [validOriginal, newerNonParent, failedPrimary].find((m) => m.id === id) || null,
                findByWorkflow: async () => {
                    legacyMediaFindByWorkflowCalled = true;
                    throw new Error("Dead db.media.findByWorkflow fallback must not be called");
                },
                updateMedia: async () => {},
            },
            trash: { getTrashedWorkflowIdSet: async () => new Set() },
        };

        const service = new GenerationRequestService({
            db: mockDb,
            workflowDispatcher: {
                dispatch: async (args) => ({ jobId: "job-tools-1", executionId: args.executionId, cost: { totalCredits: 5 } }),
            },
            folderService: { validateAndAssertUsable: async (id) => id },
            assertOwns: async () => true,
            assertOwnsAny: async () => true,
            createPlaceholder: async (_db, params) => ({
                assetId: params.assetId,
                workflowId: params.workflowId,
                mediaId: params.mediaId,
                sourceAssetId: params.sourceAssetId ?? null,
                atomic: true,
            }),
            appendMedia: async (_db, params) => ({
                id: params.mediaData.id,
                version_number: 3,
                parent_media_id: params.parentMediaId,
            }),
        });

        // 1. requestGeneration resolves source_asset_id via #media/tools getAssetById
        const genRes = await service.requestGeneration({
            userId: "user-1",
            mediaType: "video",
            body: {
                prompt: "Slow zoom across portrait",
                model: "seedance_2_5",
                project_id: "proj-tools-1",
                parameters: { input_image: "asset-tools-1" },
            },
        });
        assert.equal(genRes.ok, true);
        assert.equal(genRes.sourceAssetId, "asset-tools-1");

        // 2. requestImageEdit resolves asset via getAssetById and parent_media_id fallback via getAssetPrimaryMedia
        const editRes = await service.requestImageEdit({
            userId: "user-1",
            editType: "relight",
            body: {
                asset_id: "asset-tools-1",
                light_type: "soft",
                brightness: 60,
            },
        });
        assert.equal(editRes.ok, true);
        assert.equal(editRes.project_id, "proj-tools-1");
        assert.equal(editRes.sourceMediaId, "media-orig-tools-1");
        assert.ok(findByAssetCalls >= 1, "Expected #media/tools getAssetPrimaryMedia / getAssetById to query assetMedia.findByAsset");
        assert.equal(legacyMediaFindByWorkflowCalled, false);
    });
});
}

// ─── Source: generationWithFolder.test.js ───
{
process.env.NODE_ENV = "test";

describe("Generation & Upload Endpoints with folderId & Worker Fallback (Task F-T8)", () => {
  let server;
  let baseUrl;
  let origGetUser;
  let origVerifyWorkflowOwnership;

  let projects = [];
  let folders = [];
  let workflows = [];
  let media = [];
  let creditHolds = [];
  let origLaunch;
  let origHoldCredits;
  let origDbMethods;

  const PROJ_A = "11111111-1111-4111-8111-111111111111";
  const PROJ_B = "22222222-2222-4222-8222-222222222222";
  const FOLDER_A = "00000000-0000-4000-8000-000000000001";
  const FOLDER_B = "00000000-0000-4000-8000-000000000002";

  before(async () => {
    origVerifyWorkflowOwnership = assetService.authService.verifyAssetOwnership;
    assetService.authService.verifyAssetOwnership = async (wfId, userId) => {
      const wf = workflows.find((w) => w.id === wfId);
      if (!wf) return false;
      const proj = projects.find((p) => p.id === wf.project_id);
      return Boolean(proj && proj.user_id === userId);
    };
    origLaunch = workflowDispatcher.dispatch;
    origHoldCredits = walletService?.holdCredits;
    origDbMethods = {
      findByUser: db.projects.findByUser,
      findById: db.projects.findById,
      findOwnedProject: db.projects.findOwnedProject,
      findOwnedInProject: db.folders.findOwnedInProject,
      findOwned: db.folders.findOwned,
      createAsset: db.assets.createAsset,
      findAssetById: db.assets.findById,
      updatePrimaryMedia: db.assets.updatePrimaryMedia,
      createMedia: db.media.createMedia,
    };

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
    app.use("/v1", v1Router);
    app.post("/api/images/generated", requireAuth, generateImage);
    app.post("/api/video/generated", requireAuth, generateVideo);
    app.use((err, req, res, next) => {
      res.status(err.statusCode || 500).json({
        ok: false,
        message: err.message,
        errorCode: err.errorCode || "INTERNAL_ERROR",
      });
    });

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    supabase.auth.getUser = origGetUser;
    if (origVerifyWorkflowOwnership) assetService.authService.verifyAssetOwnership = origVerifyWorkflowOwnership;
    if (origLaunch) workflowDispatcher.dispatch = origLaunch;
    if (walletService && origHoldCredits) walletService.holdCredits = origHoldCredits;
    if (origDbMethods) {
      db.projects.findByUser = origDbMethods.findByUser;
      db.projects.findById = origDbMethods.findById;
      db.projects.findOwnedProject = origDbMethods.findOwnedProject;
      db.folders.findOwnedInProject = origDbMethods.findOwnedInProject;
      db.folders.findOwned = origDbMethods.findOwned;
      db.assets.createAsset = origDbMethods.createAsset;
      db.assets.findById = origDbMethods.findAssetById;
      db.assets.updatePrimaryMedia = origDbMethods.updatePrimaryMedia;
      db.media.createMedia = origDbMethods.createMedia;
    }
    try {
      server?.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    } catch {}
    try {
      await redisConnection?.quit().catch(() => redisConnection?.disconnect());
      await workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect());
      await rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect());
    } catch {}
  });

  beforeEach(() => {
    projects = [
      { id: PROJ_A, user_id: "user-A", project_name: "Project A" },
      { id: PROJ_B, user_id: "user-B", project_name: "Project B" },
    ];

    folders = [
      { id: FOLDER_A, project_id: PROJ_A, user_id: "user-A", name: "Valid Folder" },
      { id: FOLDER_B, project_id: PROJ_B, user_id: "user-B", name: "Foreign Folder" },
    ];

    workflows = [];
    media = [];
    creditHolds = [];

    // Mock db.projects
    db.projects.findByUser = async (userId, projectId) => {
      return projects.filter((p) => p.user_id === userId && (!projectId || p.id === projectId));
    };
    db.projects.findById = async (id) => {
      return projects.find((p) => p.id === id) || null;
    };
    db.projects.findOwnedProject = async (projectId, userId) => {
      return projects.find((p) => p.id === projectId && p.user_id === userId) || null;
    };

    // Mock db.folders
    db.folders.findOwnedInProject = async (folderId, projectId, userId) => {
      return folders.find((f) => f.id === folderId && f.project_id === projectId && f.user_id === userId) || null;
    };
    db.folders.findOwned = async (folderId, userId) => {
      return folders.find((f) => f.id === folderId && f.user_id === userId) || null;
    };

    // Mock db.assets
    db.assets.createAsset = async (data) => {
      const record = { id: data.id || `wf-${Date.now()}`, ...data };
      workflows.push(record);
      return record;
    };
    db.assets.findById = async (id) => workflows.find((w) => w.id === id) || null;
    db.assets.updatePrimaryMedia = async (wfId, mediaId) => {
      const wf = workflows.find((w) => w.id === wfId);
      if (wf) wf.primary_media_id = mediaId;
      return wf;
    };

    // Mock db.media
    db.media.createMedia = async (data) => {
      const record = { id: data.id || `m-${Date.now()}`, ...data };
      media.push(record);
      return record;
    };

    // Mock executionEngine / wallet
    workflowDispatcher.dispatch = async (opts) => {
      return { jobId: "job-1", executionId: opts.executionId, cost: { totalCredits: 1 } };
    };

    if (walletService) {
      walletService.holdCredits = async (userId, amount) => {
        creditHolds.push({ userId, amount });
        return { reservationId: "res-1" };
      };
    }
  });

  describe("POST /api/images/generated with folderId", () => {
    it("rejects foreign folderId with 404 and invokes 0 credit holds", async () => {
      const res = await fetch(`${baseUrl}/api/images/generated`, {
        method: "POST",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "A beautiful mountain",
          model: "seedream_v5",
          project_id: PROJ_A,
          folder_id: FOLDER_B,
        }),
      });

      assert.equal(res.status, 404);
      assert.equal(creditHolds.length, 0, "Credit holds must be 0 on foreign folderId");
      assert.equal(workflows.length, 0, "No workflow should be created");
    });

    it("accepts valid folderId and persists it on created workflow", async () => {
      const res = await fetch(`${baseUrl}/api/images/generated`, {
        method: "POST",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "A beautiful forest",
          model: "seedream_5_pro",
          project_id: PROJ_A,
          folder_id: FOLDER_A,
        }),
      });

      const data = await res.json();
      assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(data)}`);
      assert.equal(workflows.length, 1);
      assert.equal(workflows[0].folder_id, FOLDER_A);
    });
  });

  describe("POST /api/video/generated with folderId", () => {
    it("rejects foreign folderId with 404 and invokes 0 credit holds", async () => {
      const res = await fetch(`${baseUrl}/api/video/generated`, {
        method: "POST",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "A river flowing",
          model: "seedance_2_5",
          project_id: PROJ_A,
          folder_id: FOLDER_B,
        }),
      });

      assert.equal(res.status, 404);
      assert.equal(creditHolds.length, 0, "Credit holds must be 0 on foreign folderId");
    });
  });

  describe("POST /v1/assets with folder_id (and retired /api/assets/upload)", () => {
    const TINY_PNG_DATA_URI =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    it("rejects foreign folder_id with 404 and creates 0 assets", async () => {
      const res = await fetch(`${baseUrl}/v1/assets`, {
        method: "POST",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          base64: TINY_PNG_DATA_URI,
          project_id: PROJ_A,
          folder_id: FOLDER_B,
        }),
      });

      assert.equal(res.status, 404);
      const body = await res.json();
      assert.equal(body.error?.type, "not_found_error");
      assert.equal(workflows.length, 0);
    });

    it("accepts valid folder_id on POST /v1/assets and associates asset to folder", async () => {
      const res = await fetch(`${baseUrl}/v1/assets`, {
        method: "POST",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          base64: TINY_PNG_DATA_URI,
          project_id: PROJ_A,
          folder_id: FOLDER_A,
        }),
      });

      const body = await res.json();
      assert.equal(res.status, 201, `Expected 201, got ${res.status}: ${JSON.stringify(body)}`);
      assert.equal(body.data?.folder_id, FOLDER_A);
      assert.equal(workflows.length, 1);
      assert.equal(workflows[0].folder_id, FOLDER_A);
    });

    it("resolves project_id from valid folder_id when project_id is omitted on POST /v1/assets", async () => {
      const res = await fetch(`${baseUrl}/v1/assets`, {
        method: "POST",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          base64: TINY_PNG_DATA_URI,
          folder_id: FOLDER_A,
        }),
      });

      const body = await res.json();
      assert.equal(res.status, 201, `Expected 201, got ${res.status}: ${JSON.stringify(body)}`);
      assert.equal(body.data?.project_id, PROJ_A);
      assert.equal(body.data?.folder_id, FOLDER_A);
      assert.equal(workflows.length, 1);
      assert.equal(workflows[0].folder_id, FOLDER_A);
    });

    it("retired POST /api/assets/upload returns 404 on apiRouter", async () => {
      const res = await fetch(`${baseUrl}/api/assets/upload`, {
        method: "POST",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          base64: TINY_PNG_DATA_URI,
          project_id: PROJ_A,
          folder_id: FOLDER_A,
        }),
      });

      assert.equal(res.status, 404);
      assert.equal(workflows.length, 0);
    });
  });
});
}

// ─── Source: targetColumnsAndEntryPointWiringBoundary.test.js ───
{
/**
 * Boundary Tests: F2.2 — RunRepository Target Columns & Entry Point Wiring Invariants
 *
 * Verifies:
 * 1. F2.2-a: RunRepository writes and reads `v1_workflow_id`, `target_media_ids`, and `metadata`
 *    as first-class database columns in Supabase.
 * 2. F2.2-a: Backward compatibility for pre-migration rows: falls back to execution_plan
 *    targetWorkflowId / targetMediaIds if present.
 * 3. F2.2-a: Fail-closed invariant: runs without targets have null/empty targets and fail closed
 *    with normalized errors upon node persistence (never falling back to user input).
 * 4. F2.2-b: CharacterGenerationService.enqueueSheetGeneration creates placeholder media and
 *    propagates its mediaId and server-verified targets into runtime input and serverContext.
 * 5. F2.2-b: imageController.generateImage and videoController.generateVideo pass explicit
 *    server-verified targets (serverWorkflowId, serverMediaIds, serverProjectId).
 * 6. F2.2-b: End-to-end integration: execution of queued character sheet job completes the placeholder.
 */


after(async () => {
  try {
    await redisConnection.quit().catch(() => redisConnection.disconnect());
    await workerRedisConnection.quit().catch(() => workerRedisConnection.disconnect());
  } catch {}
});

describe("F2.2-b — Entry Point Wiring & Target Media Propagation Tests", () => {
  let origLaunch;
  let origJobQueueService;
  let origDbAssets;
  let origDbMedia;
  let origDbProjects;

  beforeEach(() => {
    origLaunch = workflowDispatcher.dispatch;
    origJobQueueService = workflowDispatcher.queue;
    origDbAssets = db.assets;
    origDbMedia = db.media;
    origDbProjects = db.projects;
  });

  afterEach(() => {
    workflowDispatcher.dispatch = origLaunch;
    workflowDispatcher.queue = origJobQueueService;
    db.assets = origDbAssets;
    db.media = origDbMedia;
    db.projects = origDbProjects;
  });

  it("TEST 5: CharacterGenerationService.enqueueSheetGeneration creates placeholder, links character_media, and propagates polymorphic serverContext", async () => {
    let capturedMediaCreate = null;
    let capturedCharMediaLink = null;
    let capturedPrepare = null;

    const fakeMedia = {
      id: "media-char-placeholder-777",
      project_id: "proj-111",
      step_id: "image_generation",
      status: "processing",
    };

    const mockDb = {
      media: {
        createMedia: async (payload) => {
          capturedMediaCreate = payload;
          return fakeMedia;
        },
      },
      characterMedia: {
        attachMedia: async (payload) => {
          capturedCharMediaLink = payload;
          return { character_id: payload.characterId, media_id: payload.mediaId, role: payload.role };
        },
      },
    };

    const mockExecutionEngine = {
      dispatch: async (params) => {
        capturedPrepare = params;
        return {
          executionId: params.executionId,
          workflowRunId: params.executionId,
        };
      },
    };

    const service = new CharacterGenerationService({
      db: mockDb,
      workflowDispatcher: mockExecutionEngine,
    });

    const res = await service.enqueueSheetGeneration({
      characterId: "char-wf-888",
      prompt: "cyberpunk warrior",
      references: [],
      projectId: "proj-111",
      userId: "user-123",
      name: "Cyber Warrior",
    });

    assert.ok(res);
    assert.ok(capturedMediaCreate, "Placeholder media must be created in DB");
    assert.strictEqual(capturedMediaCreate.workflow_id, undefined, "workflow_id must NOT be written to media");
    assert.strictEqual(capturedCharMediaLink?.characterId, "char-wf-888", "character_media relation must be created");
    assert.strictEqual(capturedCharMediaLink?.mediaId, "media-char-placeholder-777");
    assert.strictEqual(capturedCharMediaLink?.role, "sheet");
    assert.strictEqual("autoPrimary" in capturedCharMediaLink, false, "character_media attach must NOT pass autoPrimary");

    assert.ok(capturedPrepare, "executionEngine.launch must be called");
    assert.notStrictEqual(capturedPrepare.executionId, "char-wf-888", "H9: executionId must be a fresh UUID, never characterId");
    assert.strictEqual(capturedPrepare.input.media_id, "media-char-placeholder-777", "media_id must match placeholder media ID");
    assert.deepStrictEqual(capturedPrepare.input.serverMediaIds, ["media-char-placeholder-777"], "serverMediaIds must include placeholder media ID");
    assert.strictEqual(capturedPrepare.input.character_id, "char-wf-888", "character_id must be set");
    assert.strictEqual(capturedPrepare.input.target_type, "character", "target_type must be character");
    assert.strictEqual(capturedPrepare.input.serverProjectId, "proj-111", "serverProjectId must be set");
    assert.strictEqual(capturedPrepare.input.verify_ownership, false, "verified character sheet dispatch must set verify_ownership: false");
    assert.strictEqual(capturedPrepare.serverContext?.targetType, "character");
    assert.strictEqual(capturedPrepare.serverContext?.characterId, "char-wf-888");
    assert.deepStrictEqual(capturedPrepare.serverContext?.mediaIds, ["media-char-placeholder-777"], "serverContext.mediaIds must include placeholder media");
  });

  it("TEST 6: imageController.generateImage creates workflow and placeholder and propagates server targets", async () => {
    let capturedPrepare = null;

    workflowDispatcher.dispatch = async (params) => {
      capturedPrepare = params;
      return {
        jobId: "job-img-123",
        executionId: params.executionId,
        cost: { totalCredits: 2 },
      };
    };

    db.projects = {
      findById: async () => ({ id: "proj-123", user_id: "user-test" }),
    };

    const fakeWorkflow = { id: "wf-img-456", project_id: "proj-123" };
    db.assets = {
      createAsset: async () => fakeWorkflow,
      updateFields: async () => {},
    };

    const fakeMedia = { id: "media-img-789", workflow_id: "wf-img-456" };
    db.media = {
      createMedia: async () => fakeMedia,
      updateMedia: async () => fakeMedia,
    };

    const req = {
      user: { id: "user-test" },
      body: {
        prompt: "A beautiful mountain landscape",
        projectId: "proj-123",
        model: "nano_banana_2_1",
      },
    };

    let statusCode = null;
    let jsonResponse = null;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(data) {
        jsonResponse = data;
        return this;
      },
    };

    await generateImage(req, res);

    assert.ok(jsonResponse);
    assert.strictEqual(jsonResponse.ok, true);
    assert.ok(jsonResponse.workflowId);
    assert.ok(jsonResponse.mediaId);

    assert.ok(capturedPrepare, "executionEngine.launch must be called");
    assert.strictEqual(capturedPrepare.input.workflow_id, jsonResponse.workflowId);
    assert.strictEqual(capturedPrepare.input.media_id, jsonResponse.mediaId);
    assert.strictEqual(capturedPrepare.input.serverWorkflowId, jsonResponse.workflowId, "serverWorkflowId must be set");
    assert.deepStrictEqual(capturedPrepare.input.serverMediaIds, [jsonResponse.mediaId], "serverMediaIds must contain mediaId");
    assert.strictEqual(capturedPrepare.input.serverProjectId, "proj-123", "serverProjectId must be set");
  });

  it("TEST 7: videoController.generateVideo creates workflow and placeholder and propagates server targets", async () => {
    let capturedPrepare = null;

    workflowDispatcher.dispatch = async (params) => {
      capturedPrepare = params;
      return {
        jobId: "job-vid-123",
        executionId: params.executionId,
        cost: { totalCredits: 10 },
      };
    };

    db.projects = {
      findById: async () => ({ id: "proj-vid-1", user_id: "user-vid-test" }),
    };

    const fakeWorkflow = { id: "wf-vid-555", project_id: "proj-vid-1" };
    db.assets = {
      createAsset: async () => fakeWorkflow,
      updateFields: async () => {},
    };

    const fakeMedia = { id: "media-vid-666", workflow_id: "wf-vid-555" };
    db.media = {
      createMedia: async () => fakeMedia,
      updateMedia: async () => fakeMedia,
    };

    const req = {
      user: { id: "user-vid-test" },
      body: {
        prompt: "A drone flying over the ocean at sunset",
        projectId: "proj-vid-1",
        model: "seedance_2_5",
      },
    };

    let statusCode = null;
    let jsonResponse = null;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(data) {
        jsonResponse = data;
        return this;
      },
    };

    await generateVideo(req, res);

    assert.ok(jsonResponse);
    assert.strictEqual(jsonResponse.ok, true);
    assert.ok(jsonResponse.workflowId);
    assert.ok(jsonResponse.mediaId);

    assert.ok(capturedPrepare, "executionEngine.launch must be called");
    assert.strictEqual(capturedPrepare.input.workflow_id, jsonResponse.workflowId);
    assert.strictEqual(capturedPrepare.input.media_id, jsonResponse.mediaId);
    assert.strictEqual(capturedPrepare.input.serverWorkflowId, jsonResponse.workflowId, "serverWorkflowId must be set");
    assert.deepStrictEqual(capturedPrepare.input.serverMediaIds, [jsonResponse.mediaId], "serverMediaIds must contain mediaId");
    assert.strictEqual(capturedPrepare.input.serverProjectId, "proj-vid-1", "serverProjectId must be set");
  });

  it("TEST 8: End-to-end integration: Character generation sheet completes target placeholder media via ExecutionEngine", async () => {
    let mediaRecord = {
      id: "media-e2e-char-1",
      workflow_id: "char-wf-e2e-999",
      project_id: "proj-e2e",
      step_id: "character_sheet",
      status: "processing",
      url: null,
    };

    db.media = {
      createMedia: async (payload) => {
        mediaRecord = { ...mediaRecord, ...payload, id: "media-e2e-char-1" };
        return mediaRecord;
      },
      findByWorkflow: async (wfId) => {
        return wfId === "char-wf-e2e-999" ? [mediaRecord] : [];
      },
      updateMedia: async (mediaId, patch) => {
        if (mediaId === "media-e2e-char-1") {
          mediaRecord = { ...mediaRecord, ...patch };
        }
        return mediaRecord;
      },
      updateFields: async (mediaId, patch) => {
        if (mediaId === "media-e2e-char-1") {
          mediaRecord = { ...mediaRecord, ...patch };
        }
        return mediaRecord;
      },
    };

    let prelinkedCharacterMediaId = null;
    const origCharMedia = db.characterMedia;
    db.characterMedia = {
      attachMedia: async ({ characterId, mediaId, role }) => {
        prelinkedCharacterMediaId = mediaId;
        return { character_id: characterId, media_id: mediaId, role };
      },
    };
    db.characters = {
      upsert: async () => ({ id: "char-wf-e2e-999" }),
      updateCharacter: async () => ({}),
      findByCharacterId: async (id) => ({ id, user_id: "11111111-1111-4111-8111-111111111111" }),
    };

    try {
    let enqueuedJobData = null;
    const mockQueue = {
      add: async (_name, jobData, opts) => {
        enqueuedJobData = jobData;
        return { id: opts?.jobId || "job-char-e2e" };
      },
    };

    const mockWallet = {
      reserve: async ({ referenceId }) => ({
        reservationId: referenceId || "hold-test-e2e",
        referenceId: referenceId || "hold-test-e2e",
        status: "held",
      }),
      commitHoldIdempotent: async () => ({ status: "COMPLETED" }),
      rollback: async () => ({ status: "FAILED" }),
      extendHold: async () => ({ status: "extended" }),
    };

    workflowDispatcher.queue = mockQueue;

    // 1. CharacterGenerationService creates placeholder, links it to character upfront, & enqueues
    const charGenService = new CharacterGenerationService({
      db,
      workflowDispatcher,
    });

    await charGenService.enqueueSheetGeneration({
      characterId: "char-wf-e2e-999",
      prompt: "A cybernetic samurai warrior",
      references: [],
      projectId: "proj-e2e",
      userId: "11111111-1111-4111-8111-111111111111",
      name: "Cyber Samurai",
    });

    assert.strictEqual(
      prelinkedCharacterMediaId,
      "media-e2e-char-1",
      "CharacterGenerationService must link placeholder media_id to character upfront"
    );
    assert.ok(enqueuedJobData, "Job must have been enqueued");
    assert.strictEqual(enqueuedJobData.input.media_id, "media-e2e-char-1");
    assert.deepStrictEqual(enqueuedJobData.input.serverMediaIds, ["media-e2e-char-1"]);

    // 2. Worker executes queued job end-to-end with fresh standalone workflow engine
    const result = await createWorkflowEngine().runWorkflow(enqueuedJobData.useCaseId, enqueuedJobData.input, {
      userId: enqueuedJobData.userId,
      executionId: enqueuedJobData.executionId,
      runId: enqueuedJobData.workflowRunId,
      nodeContext: {
        db,
        executeLLM: async ({ prompt }) => ({
          content: prompt,
          json: {
            is_safe: true,
            sanitized_prompt: prompt,
            prompt,
            description: prompt,
            character_description: prompt,
          },
        }),
        executeGeneration: async () => ({
          assets: [{ url: "https://storage.openart.ai/character-sheets/turnaround-char-999.png", width: 1344, height: 768 }],
        }),
      },
    });

    assert.strictEqual(result.status, "completed");
    // Assert target placeholder media is now completed with the generated URL!
    assert.strictEqual(mediaRecord.status, "success");
    assert.strictEqual(mediaRecord.url, "https://storage.openart.ai/character-sheets/turnaround-char-999.png");
    } finally {
      db.characterMedia = origCharMedia;
    }
  });
});
}
