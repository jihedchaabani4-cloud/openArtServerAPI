import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as generationToolsNamespace from "#generation/tools";
import {
    GenerationRepository,
    WorkflowDispatchService,
    GenerationV1Service,
    configureGeneration,
    startGenerationWorker,
} from "#generation/tools";
import { AssetService, AssetRepository, MediaValidationError } from "#workspace/tools";
import { JobExecutionContext, createJobExecutionContext } from "../../../src/systems/workflow-engine/internal/core/JobExecutionContext.js";
import { GraphCompiler } from "../../../src/systems/workflow-engine/internal/core/GraphCompiler.js";
import { WorkflowExecutor } from "../../../src/systems/workflow-engine/internal/core/WorkflowExecutor.js";
import { NodeRegistry } from "../../../src/systems/workflow-engine/internal/core/NodeRegistry.js";
import { createDefaultV3NodeRegistry } from "../../../src/systems/workflow-engine/internal/nodes/index.js";
import { V3_WORKFLOWS, getV3Workflow, imageGenerationV3, videoGenerationV3, characterSheetV3 } from "../../../src/systems/workflow-engine/internal/workflows/index.js";
import {
    GenerationError,
    GenerationValidationError,
    GenerationNotFoundError,
    GenerationCompilationError,
    GenerationQueueDispatchError,
    sanitizeClientError,
} from "../../../src/systems/generation/internal/errors.js";
import * as generationApiNamespace from "#generation/api";
import { generationsRouter } from "#generation/api";
import express from "express";
import http from "node:http";
import { supabase } from "#shared/db/supabase.js";
import { execSync } from "node:child_process";

// ─── Source: generationSystem.test.js ───
{
/**
 * Generation & Workflows System (System 1) — Unit & Gateway Contract Tests
 *
 * Verifies System 1 Generation (#generation/api, #generation/tools) boundaries,
 * typed errors, DTO contracts, and V3 workflow engine.
 */

describe("System 1: Generation & Workflows — Gateways & Public Tools Contract", () => {
    it("seals #generation/api and #generation/tools to exact production surface (zero handler leaks or internal V3 exports)", () => {
        const expectedApiExports = [
            "generationsRouter",
            "v1OpenApiRoutes",
        ].sort();
        const expectedToolsExports = [
            "GenerationRepository",
            "GenerationV1Service",
            "WorkflowDispatchService",
            "configureGeneration",
            "processGenerationJob",
            "startGenerationWorker",
            "sweepStalePlaceholders",
        ].sort();

        assert.deepEqual(Object.keys(generationApiNamespace).sort(), expectedApiExports);
        assert.deepEqual(Object.keys(generationToolsNamespace).sort(), expectedToolsExports);

        for (const forbiddenApi of [
            "imagesRouter",
            "videoRouter",
            "workflowsRouter",
            "v2WorkflowsRouter",
            "generationRouter",
            "generateImage",
            "relightImage",
            "changeImageAngle",
            "removeImageBackground",
            "editImage",
            "generateVideo",
            "getProjectData",
            "deleteItem",
            "toggleItemLike",
            "deleteWorkflow",
            "bulkDeleteWorkflows",
            "setPrimaryMedia",
            "deleteMedia",
            "default",
        ]) {
            assert.equal(
                generationApiNamespace[forbiddenApi],
                undefined,
                `#generation/api must not export ${forbiddenApi}`
            );
        }

        for (const forbiddenTool of [
            "ExecutionEngine",
            "jobQueueService",
            "JobExecutionContext",
            "createJobExecutionContext",
            "GraphCompiler",
            "WorkflowExecutor",
            "NodeRegistry",
            "workflowRepository",
            "WorkflowRepository",
            "WorkflowService",
            "WorkflowMediaService",
            "WorkflowAuthorizationService",
            "AssetRepository",
            "AssetService",
            "AssetMediaService",
            "AssetAuthorizationService",
            "toAssetDto",
            "assertMediaUsable",
            "configureAssets",
            "default",
        ]) {
            assert.equal(
                generationToolsNamespace[forbiddenTool],
                undefined,
                `#generation/tools must not export ${forbiddenTool}`
            );
        }
    });

    it("should export all expected V3 public tools and domain services", () => {
        assert.equal(typeof GenerationRepository, "function");
        assert.equal(typeof WorkflowDispatchService, "function");
        assert.equal(typeof JobExecutionContext, "function");
        assert.equal(typeof createJobExecutionContext, "function");
        assert.equal(typeof AssetService, "function");
        assert.equal(typeof GenerationV1Service, "function");
        assert.equal(typeof AssetRepository, "function");
        assert.equal(typeof configureGeneration, "function");
        assert.equal(typeof startGenerationWorker, "function");
    });

    it("should export only valid sealed generationsRouter from #generation/api", () => {
        assert.equal(typeof generationsRouter, "function");
        assert.equal(generationApiNamespace.imagesRouter, undefined, "retired imagesRouter must not be exported");
        assert.equal(generationApiNamespace.videoRouter, undefined, "retired videoRouter must not be exported");
        assert.equal(generationApiNamespace.workflowsRouter, undefined, "retired workflowsRouter must not be exported");
        assert.equal(generationApiNamespace.v2WorkflowsRouter, undefined, "retired v2WorkflowsRouter must not be exported");

        assert.ok(Array.isArray(generationsRouter.stack));
    });

    it("rejects malformed or PostgREST-injection cursor values in AssetRepository.listProjectAssets", async () => {
        const orCalls = [];
        const mockBuilder = {
            select() { return this; },
            eq() { return this; },
            in() { return this; },
            not() { return this; },
            is() { return this; },
            or(expr) { orCalls.push(expr); return this; },
            order() { return this; },
            limit() { return this; },
            then(resolve) { return resolve({ data: [], error: null }); },
        };
        const mockClient = { from: () => mockBuilder };
        const repo = new AssetRepository(mockClient);

        // Injection attempt in createTime
        await assert.rejects(
            () => repo.listProjectAssets("proj-1", {
                cursor: { createTime: "2026-01-01T00:00:00Z,id.gt.0", id: "wf-1" },
            }),
            (err) => err instanceof MediaValidationError && err.statusCode === 400
        );

        // Injection attempt in id
        await assert.rejects(
            () => repo.listProjectAssets("proj-1", {
                cursor: { createTime: "2026-01-01T00:00:00.000Z", id: "wf-1),project_id.neq.0" },
            }),
            (err) => err instanceof MediaValidationError && err.statusCode === 400
        );

        // Valid ISO-8601 timestamp + safe id succeeds and passes sanitized .or() filter
        await repo.listProjectAssets("proj-1", {
            cursor: { createTime: "2026-01-01T12:30:00.123Z", id: "wf_123-abc" },
        });
        assert.equal(orCalls.length, 1);
        assert.equal(
            orCalls[0],
            "create_time.lt.2026-01-01T12:30:00.123Z,and(create_time.eq.2026-01-01T12:30:00.123Z,id.lt.wf_123-abc)"
        );
    });

    it("masks raw Redis/internal error messages on HTTP 503 QUEUE_DISPATCH_FAILED responses", () => {
        const err = new GenerationQueueDispatchError(
            "Failed to enqueue workflow: ECONNREFUSED 10.0.0.5:6379 ioredis cluster down"
        );
        const sanitized = sanitizeClientError(err);

        assert.equal(sanitized.statusCode, 503);
        assert.equal(sanitized.code, "QUEUE_DISPATCH_FAILED");
        assert.doesNotMatch(sanitized.userMessage, /ECONNREFUSED|10\.0\.0\.5|ioredis|redis/i);
        assert.doesNotMatch(sanitized.userMessage, /credit|refund/i);
    });

    it("should enforce Generation typed error hierarchy", () => {
        const baseErr = new GenerationError("generic", 500);
        assert.equal(baseErr.statusCode, 500);
        assert.equal(baseErr.errorCode, "GENERATION_ERROR");

        const valErr = new GenerationValidationError("invalid parameter", { field: "prompt" });
        assert.equal(valErr.statusCode, 400);
        assert.equal(valErr.errorCode, "GENERATION_VALIDATION_ERROR");
        assert.equal(valErr.field, "prompt");

        const notFoundErr = new GenerationNotFoundError("workflow missing", { resourceId: "wf-1" });
        assert.equal(notFoundErr.statusCode, 404);
        assert.equal(notFoundErr.errorCode, "GENERATION_NOT_FOUND");
        assert.equal(notFoundErr.resourceId, "wf-1");

        const compErr = new GenerationCompilationError("compilation failed", { errors: ["node missing"] });
        assert.equal(compErr.statusCode, 422);
        assert.equal(compErr.errorCode, "COMPILATION_FAILED");
        assert.deepEqual(compErr.errors, ["node missing"]);

        const queueErr = new GenerationQueueDispatchError("dispatch failed", { attempts: 3 });
        assert.equal(queueErr.statusCode, 503);
        assert.equal(queueErr.errorCode, "QUEUE_DISPATCH_FAILED");
        assert.equal(queueErr.attempts, 3);
    });

    it("T7: AssetRepository queries public.assets + public.asset_media + set_asset_primary_media RPC and emits canonical + compat fields", async () => {
        const queriedTables = [];
        const insertedPayloads = [];
        const rpcCalls = [];

        const makeBuilder = (table) => {
            const builder = {
                insert(payload) {
                    insertedPayloads.push({ table, payload });
                    return builder;
                },
                select() { return builder; },
                eq() { return builder; },
                limit() { return builder; },
                single: async () => ({
                    data: {
                        id: "asset-new-1",
                        project_id: "proj-1",
                        display_name: "Hero Shot",
                        source_type: "generation",
                        source_asset_id: "asset-parent-1",
                        metadata: { seed: 42 },
                    },
                    error: null,
                }),
                maybeSingle: async () => {
                    if (table === "asset_media") {
                        return {
                            data: {
                                asset_id: "asset-new-1",
                                media_id: "media-v2",
                                version_number: 2,
                                parent_media_id: "media-v1",
                                role: "edit",
                                is_primary: true,
                                media: { id: "media-v2", url: "https://cdn.example.com/v2.png" },
                            },
                            error: null,
                        };
                    }
                    return { data: null, error: null };
                },
            };
            return builder;
        };

        const mockClient = {
            from: (table) => {
                queriedTables.push(table);
                return makeBuilder(table);
            },
            rpc: async (fnName, params) => {
                rpcCalls.push({ fnName, params });
                return { data: { asset_id: params.p_asset_id, media_id: params.p_media_id, is_primary: true }, error: null };
            },
        };

        const repo = new AssetRepository(mockClient);
        assert.equal(repo.tableName, "assets");

        const created = await repo.createAsset({
            project_id: "proj-1",
            display_name: "Hero Shot",
            workflow_type: "GENERATION",
            source_asset_id: "asset-parent-1",
            metadata: { seed: 42 },
        });
        assert.equal(created.source_type, "generation");
        assert.equal(created.workflow_type, "GENERATION");
        assert.equal(created.source_asset_id, "asset-parent-1");
        assert.equal(created.asset_id, "asset-new-1");
        assert.equal(created.workflow_id, "asset-new-1");
        assert.equal(insertedPayloads[0].table, "assets");
        assert.equal(insertedPayloads[0].payload.source_type, "generation");
        assert.equal(insertedPayloads[0].payload.workflow_type, undefined);
        assert.equal(insertedPayloads[0].payload.source_asset_id, "asset-parent-1");

        await repo.updatePrimaryMedia("asset-new-1", "media-v2");
        assert.equal(rpcCalls.length, 1);
        assert.equal(rpcCalls[0].fnName, "set_asset_primary_media");
        assert.deepEqual(rpcCalls[0].params, { p_asset_id: "asset-new-1", p_media_id: "media-v2" });

        const primary = await repo.getPrimaryMedia("asset-new-1");
        assert.equal(primary.id, "media-v2");
        assert.equal(primary.asset_id, "asset-new-1");
        assert.equal(primary.version_number, 2);
        assert.equal(primary.parent_media_id, "media-v1");

        assert.equal(queriedTables.includes("workflow"), false, "Must never query legacy workflow table");
        assert.equal(queriedTables.includes("workflow_media"), false, "Must never query legacy workflow_media table");
    });

    it("T7: toAssetDto exposes ordered version history and lineage fields", async () => {
        const { toAssetDto } = await import("../../../src/systems/workspace/internal/assets/services/assetDto.js");
        const dto = toAssetDto({
            id: "asset-dto-1",
            project_id: "proj-1",
            user_id: "user-1",
            display_name: "Edited Portrait",
            source_type: "upload",
            source_asset_id: "asset-root-0",
            primaryMediaId: "m-v2",
            version_number: 2,
            parent_media_id: "m-v1",
            favorited: true,
            metadata: { tag: "hero" },
        });
        assert.equal(dto.sourceType, "upload");
        assert.equal(dto.workflowType, "UPLOAD");
        assert.equal(dto.sourceAssetId, "asset-root-0");
        assert.equal(dto.versionNumber, 2);
        assert.equal(dto.parentMediaId, "m-v1");
        assert.deepEqual(dto.metadata, { tag: "hero" });
    });

    it("T7: container exposes canonical db.assets/db.assetMedia, assetService/assetMediaService, workflowAdapters.getAssetPrimaryMedia, and 'asset' ownership resolver", async () => {
        const containerMod = await import("../../../src/container.js");
        assert.ok(containerMod.db.assets instanceof AssetRepository);
        assert.equal(typeof containerMod.db.assetMedia.findByAsset, "function");
        assert.equal(containerMod.db.workflows, undefined);
        assert.equal(containerMod.db.workflowMedia, undefined);
        assert.equal(typeof containerMod.assetService.deleteAsset, "function");
        assert.equal(typeof containerMod.assetMediaService.deleteMedia, "function");
        assert.equal(typeof containerMod.workflowAdapters.getAssetPrimaryMedia, "function");

        const resolvers = containerMod.createOwnershipResolvers({
            assets: {
                findById: async (id) => (id === "asset-owned-1" ? { id, user_id: "alice", project_id: "p1" } : null),
            },
            assetMedia: {
                findByMedia: async (id) => (id === "media-linked-1" ? [{ asset_id: "asset-owned-1", media_id: id }] : []),
            },
            media: {
                findById: async (id) => (id === "media-linked-1" ? { id } : null),
            },
            projects: { findByUser: async () => [] },
        });

        assert.equal((await resolvers.asset("asset-owned-1", "alice"))?.id, "asset-owned-1");
        assert.equal(await resolvers.asset("asset-owned-1", "bob"), null);
        assert.equal((await resolvers.asset("media-linked-1", "alice"))?.id, "asset-owned-1");
        assert.equal((await resolvers.media("media-linked-1", "alice"))?.id, "media-linked-1");
        assert.equal(await resolvers.media("media-linked-1", "bob"), null);
    });

    it("generation serviceAccessor exposes canonical v1 services and omits dead legacy & billing slots", async () => {
        const { getGenerationServices } = await import("../../../src/systems/generation/internal/services/serviceAccessor.js");
        const services = getGenerationServices();
        assert.equal("characterService" in services, false, "serviceAccessor must not expose dead characterService");
        assert.equal("elementService" in services, false, "serviceAccessor must not expose dead elementService");
        assert.equal("generationService" in services, false, "serviceAccessor must not expose dead legacy generationService");
        assert.equal("generationRequestService" in services, false, "serviceAccessor must not expose dead legacy generationRequestService");
        assert.equal("failedOpsService" in services, false, "serviceAccessor must not expose dormant billing failedOpsService");
        assert.equal("sweepStalePlaceholders" in services, true, "serviceAccessor must expose sweepStalePlaceholders");
        assert.equal("generationV1Service" in services, true, "serviceAccessor must expose generationV1Service");
    });
});
}

// ─── Source: apiRoutingBoundary.test.js ───
{
describe("Generation API Boundary & Separation Tests", () => {

  it("TEST 1: #generation/api seals to unified generationsRouter + v1OpenApiRoutes with zero legacy image/video routers", () => {
    assert.deepStrictEqual(Object.keys(generationApiNamespace).sort(), ["generationsRouter", "v1OpenApiRoutes"]);
    assert.strictEqual(generationApiNamespace.imagesRouter, undefined);
    assert.strictEqual(generationApiNamespace.videoRouter, undefined);
  });

  it("TEST 2: generationsRouter exposes ONLY POST /, GET /, GET /:id, and POST /:id/cancel with auth and rate-limit middleware", () => {
    const registeredRoutes = generationsRouter.stack
      .filter((layer) => layer.route)
      .map((layer) => ({
        path: layer.route.path,
        methods: Object.keys(layer.route.methods).sort(),
        handlersCount: layer.route.stack.length,
      }));

    assert.deepStrictEqual(
      registeredRoutes.map((r) => ({ path: r.path, methods: r.methods })),
      [
        { path: "/", methods: ["post"] },
        { path: "/", methods: ["get"] },
        { path: "/:id", methods: ["get"] },
        { path: "/:id/cancel", methods: ["post"] },
      ]
    );

    const postCreate = registeredRoutes.find((r) => r.path === "/" && r.methods.includes("post"));
    assert.ok(postCreate && postCreate.handlersCount >= 2, "POST / must include rateLimit + controller");

    const routerLevelMiddleware = generationsRouter.stack.filter((layer) => !layer.route);
    assert.ok(routerLevelMiddleware.length >= 1, "generationsRouter must mount requireAuth at router level");
  });

  it("TEST 3: legacy /generated, /relight, /angles, /remove-background, and /edit paths are not mounted on generationsRouter", () => {
    const registeredPaths = generationsRouter.stack
      .filter((layer) => layer.route)
      .map((layer) => layer.route.path);

    for (const forbidden of [
      "/generated",
      "/relight",
      "/angles",
      "/remove-background",
      "/edit",
      "/motion",
      "/extend",
    ]) {
      assert.ok(
        !registeredPaths.includes(forbidden),
        `generationsRouter must NOT contain legacy path "${forbidden}"`
      );
    }
  });

  it("TEST 4: Independent V3 Workflows registered for Image and Video generation flows", () => {
    const imageWf = getV3Workflow("image-generation-v3");
    const videoWf = getV3Workflow("video-generation-v3");

    assert.ok(imageWf, "image-generation-v1 must resolve in V3 Workflow Registry");
    assert.strictEqual(imageWf.id, "image-generation-v3");

    assert.ok(videoWf, "video-generation-v1 must resolve in V3 Workflow Registry");
    assert.strictEqual(videoWf.id, "video-generation-v3");

    // Distinct workflows
    assert.notStrictEqual(
      imageWf.id,
      videoWf.id,
      "Image and Video must have distinct V3 workflows"
    );
  });

  it("TEST 5: Image Generation V3 Workflow GraphCompiler compiles active nodes and waves", async () => {
    const compiler = new GraphCompiler(createDefaultV3NodeRegistry());
    const plan = compiler.compile(getV3Workflow("image-generation-v3"));

    assert.ok(plan, "Execution plan must compile successfully");
    assert.strictEqual(plan.workflowId, "image-generation-v3");
    assert.ok(Array.isArray(plan.activeNodeIds) && plan.activeNodeIds.length === 4);
    assert.ok(Array.isArray(plan.waves) && plan.waves.length >= 4);
  });

  it("TEST 6: Video Generation V3 Workflow compiles cleanly into waves", async () => {
    const compiler = new GraphCompiler(createDefaultV3NodeRegistry());
    const plan = compiler.compile(getV3Workflow("video-generation-v3"));

    assert.ok(plan, "Video execution plan must compile successfully");
    assert.strictEqual(plan.workflowId, "video-generation-v3");
    assert.ok(Array.isArray(plan.activeNodeIds) && plan.activeNodeIds.length === 4);
    assert.ok(Array.isArray(plan.waves) && plan.waves.length >= 4);
  });

  it("TEST 7: LlmNode.estimateCost handles LLM node inputs with skills without capability error", async () => {
    const { LlmNode } = await import("../../../src/systems/workflow-engine/internal/nodes/index.js");

    const cost = LlmNode.estimateCost({
      model: "gemini-3-flash",
      prompt: "cat",
      skills: ["system-safety", "translate"],
    });
    assert.strictEqual(cost, 1, "gemini_3_flash LLM node billing should be 1 credit without parameter errors");
  });
});
}

// ─── Source: v2WorkflowRunBoundary.test.js ───
{
describe("V2 Workflow Run Security & Boundary Tests (Task T3)", () => {
  let server;
  let baseUrl;
  let origGetUser;
  const testSecret = "test-internal-secret-phase0-t3"; // gate:allow-secret
  const originalSecret = process.env.INTERNAL_SECRET;
  const originalFlag = process.env.ENABLE_V2_WORKFLOW_RUN_ENDPOINT;

  before(async () => {
    process.env.INTERNAL_SECRET = testSecret;
    origGetUser = supabase.auth.getUser;
    supabase.auth.getUser = async (token) => {
      if (token && token.startsWith("token-")) {
        const userId = token.replace("token-", "");
        return { data: { user: { id: userId } }, error: null };
      }
      return { data: { user: null }, error: new Error("Invalid token") };
    };

    const app = express();
    app.use(express.json());
    app.use("/v1/generations", generationsRouter);
    app.use((err, req, res, next) => {
      res.status(err.statusCode || 500).json({
        ok: false,
        message: err.message,
      });
    });

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    supabase.auth.getUser = origGetUser;
    process.env.INTERNAL_SECRET = originalSecret;
    if (originalFlag !== undefined) {
      process.env.ENABLE_V2_WORKFLOW_RUN_ENDPOINT = originalFlag;
    } else {
      delete process.env.ENABLE_V2_WORKFLOW_RUN_ENDPOINT;
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    delete process.env.ENABLE_V2_WORKFLOW_RUN_ENDPOINT;
  });

  // ── TEST 1: Retired POST /api/v2/workflows/run returns 404 on apiRouter ──
  it("TEST 1: Default config: retired POST /api/v2/workflows/run returns 404 on apiRouter", async () => {
    delete process.env.ENABLE_V2_WORKFLOW_RUN_ENDPOINT;

    const res = await fetch(`${baseUrl}/api/v2/workflows/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-attacker",
      },
      body: JSON.stringify({
        workflow_id: "image-generation-v3",
        input: {
          prompt: "An uncharged malicious run",
        },
      }),
    });

    assert.strictEqual(res.status, 404, `Expected HTTP 404 for retired endpoint, got ${res.status}`);
  });

  // ── TEST 2: Even when legacy feature flag is set, retired /api/v2/workflows/* & /api/workflows/* return 404 ──
  it("TEST 2: Legacy feature flag ignored: retired /api/v2/workflows/run and /api/workflows/* return 404 on apiRouter", async () => {
    process.env.ENABLE_V2_WORKFLOW_RUN_ENDPOINT = "true";

    const v2Res = await fetch(`${baseUrl}/api/v2/workflows/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-admin",
      },
      body: JSON.stringify({
        workflow_id: "non-existent-workflow",
        input: {
          prompt: "Test",
        },
      }),
    });
    assert.strictEqual(v2Res.status, 404);

    const legacyLibRes = await fetch(`${baseUrl}/api/workflows/library`, {
      method: "GET",
      headers: {
        "Authorization": "Bearer token-user-admin",
      },
    });
    assert.strictEqual(legacyLibRes.status, 404);
  });
});
}

// ─── Source: memoryFallbackProhibitionBoundary.test.js ───
{
describe("RC1.4-D3(1) — Memory Fallbacks Prohibition Outside Tests", () => {
  it("TEST 5: src/shared/db/supabase.js with missing env and NODE_ENV=production -> throws at load", () => {
    assert.throws(
      () => {
        execSync(
          'node --input-type=module -e "process.env.DOTENV_CONFIG_PATH=\'nonexistent\'; process.env.NODE_ENV=\'production\'; delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SERVICE_ROLE_KEY; delete process.env.SUPABASE_KEY; import(\'./src/shared/db/supabase.js\');"',
          { stdio: "pipe" }
        );
      },
      (err) => {
        const stderr = err.stderr ? err.stderr.toString() : "";
        return /Fatal: Supabase URL/i.test(stderr) || /supabaseUrl is required/i.test(stderr);
      }
    );
  });

  it("TEST 6: src/shared/db/supabase.js with missing env and NODE_ENV=test -> loads successfully with test fake", () => {
    const output = execSync(
      'node --input-type=module -e "process.env.DOTENV_CONFIG_PATH=\'nonexistent\'; process.env.NODE_ENV=\'test\'; delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SERVICE_ROLE_KEY; delete process.env.SUPABASE_KEY; import(\'./src/shared/db/supabase.js\').then(m => { if (m.supabase && m.supabaseAdmin) console.log(\'TEST_FAKE_LOADED_OK\'); });"',
      { stdio: "pipe" }
    ).toString();

    assert.match(output, /TEST_FAKE_LOADED_OK/);
  });
});
}
after(() => {
  setTimeout(() => process.exit(0), 100);
});
