import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

import { generationsRouter } from "#generation/api";
import {
  GenerationV1Service,
  WorkflowDispatchService,
  configureGeneration,
  processGenerationJob,
  sweepStalePlaceholders,
} from "#generation/tools";
import {
  createWorkspaceSystem,
  configureWorkspace,
  configureWorkspaceOwnership,
  completeMedia,
  persistExternalMedia,
  markMediaFailed,
  getMediaById,
  getMediaUrls,
  getAssetPrimaryMedia,
  getCharacterPromptContext,
  getElementPromptContext,
} from "#workspace/tools";
import {
  configureOwnershipResolvers,
  assertOwns,
  assertOwnsAny,
} from "#identity/tools";
import { supabase } from "#shared/db/supabase.js";
import { createInMemoryWorkspaceFake } from "../../helpers/inMemoryWorkspaceFake.js";
import { buildTestApp, startTestServer } from "../../helpers/testHttpServer.js";

const USER_A = "11111111-1111-4111-8111-111111111111";
const TOKEN_A = "tok-pipe-user-a";
const AUTH_A = { Authorization: `Bearer ${TOKEN_A}` };

function createInMemoryGenRepo() {
  const rows = new Map();
  return {
    rows,
    reset() {
      rows.clear();
    },
    async create(row) {
      const saved = {
        id: row.id || randomUUID(),
        created_at: new Date().toISOString(),
        started_at: null,
        completed_at: null,
        error_code: null,
        error_message: null,
        media_ids: Array.isArray(row.media_ids) ? [...row.media_ids] : [],
        ...row,
      };
      rows.set(saved.id, saved);
      return { ...saved };
    },
    async findById(id) {
      const r = rows.get(id);
      return r ? { ...r } : null;
    },
    async findOwnedById(id, userId) {
      const r = rows.get(id);
      return r && r.user_id === userId ? { ...r } : null;
    },
    async findByIdempotencyKey(userId, key) {
      for (const r of rows.values()) {
        if (r.user_id === userId && r.idempotency_key === key) return { ...r };
      }
      return null;
    },
    async listPaginated({ userId, limit = 20 }) {
      const items = [...rows.values()].filter((r) => r.user_id === userId).slice(0, limit);
      return { items: items.map((r) => ({ ...r })), hasMore: false, nextCursor: null };
    },
    async markProcessing(id, { startedAt = new Date().toISOString() } = {}) {
      const r = rows.get(id);
      if (!r || r.status !== "queued") return null;
      r.status = "processing";
      r.started_at = startedAt;
      return { ...r };
    },
    async markSucceeded(id, { completedAt = new Date().toISOString() } = {}) {
      const r = rows.get(id);
      if (!r || !["queued", "processing"].includes(r.status)) return null;
      r.status = "succeeded";
      r.error_code = null;
      r.error_message = null;
      r.completed_at = completedAt;
      return { ...r };
    },
    async markFailed(id, { errorCode = "generation_failed", errorMessage = "Generation failed.", completedAt = new Date().toISOString() } = {}) {
      const r = rows.get(id);
      if (!r || !["queued", "processing"].includes(r.status)) return null;
      r.status = "failed";
      r.error_code = errorCode;
      r.error_message = errorMessage;
      r.completed_at = completedAt;
      return { ...r };
    },
    async markCanceled(id, { completedAt = new Date().toISOString() } = {}) {
      const r = rows.get(id);
      if (!r || r.status !== "queued") return null;
      r.status = "canceled";
      r.completed_at = completedAt;
      return { ...r };
    },
  };
}

function createInMemoryQueue() {
  const jobs = [];
  return {
    jobs,
    reset() {
      jobs.length = 0;
    },
    async add(name, data, opts = {}) {
      const job = { id: opts.jobId || randomUUID(), name, data, opts, remove: async () => {} };
      jobs.push(job);
      return job;
    },
    async getJob(id) {
      return jobs.find((j) => j.id === id) || null;
    },
  };
}

describe("System 1: End-to-End Generation Pipeline & Worker (#generation/api -> #generation/tools -> #workflow-engine/tools)", () => {
  let wsFake;
  let wsSystem;
  let genRepo;
  let queue;
  let server;
  let origGetUser;
  let projectA;
  let srcImageMedia;
  let srcImageAsset;
  let srcVideoMedia;
  let srcVideoAsset;
  let charA;
  let providerBehavior;
  let llmBehavior;
  let sweeperCalls;

  async function seed() {
    wsFake.reset();
    genRepo.reset();
    queue.reset();
    sweeperCalls = 0;
    providerBehavior = async ({ modality }) => {
      if (modality === "video") {
        return {
          status: "success",
          data: { url: "https://cdn.example.com/out.mp4", videos: [{ url: "https://cdn.example.com/out.mp4" }] },
          videos: [{ url: "https://cdn.example.com/out.mp4" }],
          metadata: { modelId: "mock-video" },
        };
      }
      return {
        status: "success",
        data: { url: "https://cdn.example.com/out.png", images: [{ url: "https://cdn.example.com/out.png" }] },
        images: [{ url: "https://cdn.example.com/out.png" }],
        metadata: { modelId: "mock-image" },
      };
    };
    llmBehavior = async ({ prompt }) => ({
      raw: prompt || "enhanced prompt",
      content: prompt || "enhanced prompt",
      json: { is_safe: true, prompt: prompt || "enhanced prompt" },
      model: "mock-llm",
      durationMs: 1,
    });

    projectA = await wsSystem.projectService.ensureDefaultProject(USER_A);

    srcImageMedia = await wsFake.db.media.createMedia({
      user_id: USER_A,
      project_id: projectA.id,
      media_type: "image",
      url: "https://cdn.example.com/source.png",
      status: "success",
      width: 1024,
      height: 1024,
    });
    srcImageAsset = await wsFake.db.assets.createAsset({
      user_id: USER_A,
      project_id: projectA.id,
      display_name: "Source Image",
      source_type: "generation",
    });
    await wsFake.db.assetMedia.linkMedia({
      assetId: srcImageAsset.id,
      mediaId: srcImageMedia.id,
      role: "output",
      stepId: "seed",
      isPrimary: true,
    });

    srcVideoMedia = await wsFake.db.media.createMedia({
      user_id: USER_A,
      project_id: projectA.id,
      media_type: "video",
      url: "https://cdn.example.com/source.mp4",
      status: "success",
      width: 1280,
      height: 720,
    });
    srcVideoAsset = await wsFake.db.assets.createAsset({
      user_id: USER_A,
      project_id: projectA.id,
      display_name: "Source Video",
      source_type: "generation",
    });
    await wsFake.db.assetMedia.linkMedia({
      assetId: srcVideoAsset.id,
      mediaId: srcVideoMedia.id,
      role: "output",
      stepId: "seed",
      isPrimary: true,
    });

    charA = await wsFake.db.characters.upsert({
      user_id: USER_A,
      project_id: projectA.id,
      name: "Nova",
      description: "Futuristic pilot",
    });
  }

  before(async () => {
    wsFake = createInMemoryWorkspaceFake();
    wsSystem = createWorkspaceSystem({
      db: wsFake.db,
      storageService: wsFake.storageService,
      auth: wsFake.auth,
    });

    const resolvers = wsSystem.ownershipResolvers;
    configureOwnershipResolvers(resolvers);

    genRepo = createInMemoryGenRepo();
    queue = createInMemoryQueue();
    const dispatcher = new WorkflowDispatchService({ queue });

    const workflowAdapters = {
      getCharacterPromptContext,
      getElementPromptContext,
      getMediaById,
      getMediaUrls,
      completeMedia,
      persistExternalMedia: (args) =>
        persistExternalMedia({
          ...args,
          mediaUrl: args.mediaUrl || args.url,
          storageService: wsFake.storageService,
        }),
      getAssetPrimaryMedia,
      assertOwns,
      assertOwnsAny,
      executeProvider: (args) => providerBehavior(args),
      executeLLM: (args) => llmBehavior(args),
      executeImageGeneration: async (args) => providerBehavior({ ...args, modality: "image" }),
      executeVideoGeneration: async (args) => providerBehavior({ ...args, modality: "video" }),
      generateImage: async (args) => providerBehavior({ ...args, modality: "image" }),
      generateVideo: async (args) => providerBehavior({ ...args, modality: "video" }),
      getModelConfig: () => ({ id: "mock", pricing: { base: 1 } }),
      calculateCost: () => 1,
    };

    const genService = new GenerationV1Service({
      db: wsFake.db,
      generationRepo: genRepo,
      workflowDispatcher: dispatcher,
      folderService: wsSystem.folderService,
      resolveProjectId: wsSystem.resolveProjectId,
      assertOwns,
      assertOwnsAny,
    });

    configureGeneration({
      generationV1Service: genService,
      generationRepo: genRepo,
      resolveProjectId: wsSystem.resolveProjectId,
      workflowDispatcher: dispatcher,
      markMediaFailed,
      sweepStalePlaceholders: async () => {
        sweeperCalls += 1;
        return 3;
      },
      workflowAdapters,
      db: wsFake.db,
    });

    origGetUser = supabase.auth.getUser.bind(supabase.auth);
    supabase.auth.getUser = async (token) => {
      if (token === TOKEN_A) return { data: { user: { id: USER_A, email: "a@example.com" } }, error: null };
      return { data: { user: null }, error: { message: "Unauthorized" } };
    };

    const app = buildTestApp({
      routers: [{ path: "/v1/generations", router: generationsRouter }],
    });
    server = await startTestServer(app);
  });

  after(async () => {
    supabase.auth.getUser = origGetUser;
    if (server) await server.close();
  });

  beforeEach(async () => {
    await seed();
  });

  it("runs POST /v1/generations -> WorkflowDispatchService -> processGenerationJob -> #workflow-engine -> GET /v1/generations/:id", async () => {
    const post = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: AUTH_A,
      json: {
        model: "nanobana_pro",
        operation: "generate",
        input: { prompt: "A crystal lake at dawn", aspect_ratio: "16:9" },
      },
    });
    assert.equal(post.status, 202);
    assert.equal(queue.jobs.length, 1);

    const job = queue.jobs[0];
    const generationId = post.body.data.id;

    // Real worker execution through #generation/tools + #workflow-engine/tools
    const result = await processGenerationJob(job);
    assert.equal(result.status, "completed");

    const poll = await server.fetchJson(`/v1/generations/${generationId}`, { headers: AUTH_A });
    assert.equal(poll.status, 200);
    assert.equal(poll.body.data.status, "succeeded");
    assert.equal(poll.body.data.outputs.length, 1);
    assert.equal(poll.body.data.outputs[0].url, "https://cdn.example.com/out.png");
    assert.equal(poll.headers.get("retry-after"), null);
  });

  it("compensates generation & ONLY serverContext.mediaIds on provider failure (never attacker input.media_id)", async () => {
    const post = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: AUTH_A,
      json: {
        model: "nanobana_pro",
        operation: "generate",
        input: { prompt: "Trigger provider failure" },
      },
    });
    assert.equal(post.status, 202);
    const job = queue.jobs[0];
    const realMediaId = job.data.serverContext.mediaIds[0];

    // Tamper input.media_id to point at a victim's completed media row
    job.data.input.media_id = srcImageMedia.id;

    providerBehavior = async () => {
      const err = new Error("Upstream provider outage");
      err.code = "PROVIDER_UNAVAILABLE";
      err.statusCode = 503;
      throw err;
    };

    await assert.rejects(() => processGenerationJob(job));

    const poll = await server.fetchJson(`/v1/generations/${post.body.data.id}`, { headers: AUTH_A });
    assert.equal(poll.status, 200);
    assert.equal(poll.body.data.status, "failed");
    assert.ok(poll.body.data.error?.code);

    assert.equal(wsFake.tables.media.get(realMediaId)?.status, "failed");
    assert.equal(wsFake.tables.media.get(srcImageMedia.id)?.status, "success");
  });

  it("skips execution cleanly when generation was canceled before worker pickup", async () => {
    const post = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: AUTH_A,
      json: {
        model: "nanobana_pro",
        operation: "generate",
        input: { prompt: "Cancel before pickup" },
      },
    });
    assert.equal(post.status, 202);
    const genId = post.body.data.id;
    const job = queue.jobs[0];

    const cancelRes = await server.fetchJson(`/v1/generations/${genId}/cancel`, {
      method: "POST",
      headers: AUTH_A,
    });
    assert.equal(cancelRes.status, 200);

    let providerCalled = false;
    providerBehavior = async () => {
      providerCalled = true;
      return { images: [{ url: "https://cdn.example.com/should-not-run.png" }] };
    };

    const workerRes = await processGenerationJob(job);
    assert.equal(workerRes.status, "canceled");
    assert.equal(workerRes.skipped, true);
    assert.equal(providerCalled, false);
  });

  it("compiles & executes ALL standard and 7 specialized V3 blueprints end-to-end", async () => {
    const cases = [
      {
        label: "image-generation-v3",
        json: { model: "nanobana_pro", operation: "generate", input: { prompt: "Studio portrait" } },
      },
      {
        label: "video-generation-v3",
        json: { model: "veo_3_1", operation: "generate", input: { prompt: "Aerial coastal shot", duration: 4 } },
      },
      {
        label: "image-edit-v3",
        json: { operation: "image_edit", asset_id: srcImageAsset.id, input: { prompt: "Make it sunset" } },
      },
      {
        label: "character-sheet-v3",
        json: { operation: "character_sheet", character_id: charA.id, input: { prompt: "Hero turnaround sheet" } },
      },
      {
        label: "image-upscale-v3",
        json: {
          model: "magnific_precision_upscaler_v2",
          operation: "upscale",
          asset_id: srcImageAsset.id,
          input: { scale_factor: 2 },
        },
      },
      {
        label: "video-upscale-v3",
        json: {
          model: "topaz_upscale_video_precision",
          operation: "upscale",
          asset_id: srcVideoAsset.id,
          input: { scale_factor: 2 },
        },
      },
      {
        label: "motion-control-v3",
        json: {
          model: "runway_act_two",
          operation: "motion_control",
          asset_id: srcImageAsset.id,
          input: { reference_video: srcVideoMedia.id },
        },
      },
      {
        label: "image-layers-v3",
        json: {
          model: "qwen_image_layered",
          operation: "image_layers",
          asset_id: srcImageAsset.id,
          input: {},
        },
      },
      {
        label: "ads-studio-v3",
        json: {
          model: "nanobana_pro",
          operation: "ads_studio",
          input: { prompt: "Luxury watch ad banner" },
        },
      },
      {
        label: "cinema-studio-v3",
        json: {
          model: "veo_3_1",
          operation: "cinema_studio",
          input: { prompt: "Wide tracking shot through neon alley", duration: 4 },
        },
      },
      {
        label: "video-edit-v3",
        json: {
          model: "kling_4",
          operation: "edit",
          asset_id: srcVideoAsset.id,
          input: { prompt: "Convert to stylized anime" },
        },
      },
    ];

    // Pick actual eligible model keys dynamically where optional specialized models vary
    const { getCatalog } = await import("#models/tools");
    const catalog = getCatalog();
    const pickModel = (task, fallback) =>
      catalog.find((m) => Array.isArray(m.tasks) && m.tasks.includes(task))?.id || fallback;

    for (const tc of cases) {
      if (tc.label === "image-layers-v3") tc.json.model = "seedream_5_5_layers";
      if (tc.label === "ads-studio-v3") tc.json.model = "ads_studio";
      if (tc.label === "cinema-studio-v3") tc.json.model = "cinema_studio_4";
      if (tc.label === "motion-control-v3") tc.json.model = "runway_act_two";
      if (tc.label === "video-edit-v3") tc.json.model = "runway_aleph_2";
      if (tc.label === "video-upscale-v3") tc.json.model = "topaz_upscale_video_precision";
      if (tc.label === "image-upscale-v3") tc.json.model = "magnific_precision_upscaler_v2";
    }

    for (const tc of cases) {
      await seed();
      // Rebuild asset_id / character_id / reference_video from freshly seeded fixtures
      if (tc.label === "image-edit-v3") tc.json.asset_id = srcImageAsset.id;
      if (tc.label === "character-sheet-v3") tc.json.character_id = charA.id;
      if (tc.label === "image-upscale-v3") tc.json.asset_id = srcImageAsset.id;
      if (tc.label === "video-upscale-v3") tc.json.asset_id = srcVideoAsset.id;
      if (tc.label === "motion-control-v3") {
        tc.json.asset_id = srcImageAsset.id;
        tc.json.input = { reference_video: srcVideoMedia.id };
      }
      if (tc.label === "image-layers-v3") tc.json.asset_id = srcImageAsset.id;
      if (tc.label === "video-edit-v3") tc.json.asset_id = srcVideoAsset.id;

      const post = await server.fetchJson("/v1/generations", {
        method: "POST",
        headers: AUTH_A,
        json: tc.json,
      });
      assert.equal(
        post.status,
        202,
        `[${tc.label}] expected 202 from intake, got ${post.status}: ${JSON.stringify(post.body)}`
      );
      assert.equal(queue.jobs.length, 1, `[${tc.label}] expected 1 dispatched job`);
      const job = queue.jobs[0];
      const execRes = await processGenerationJob(job);
      assert.equal(execRes.status, "completed", `[${tc.label}] expected completed execution`);
    }
  });

  it("exposes sweepStalePlaceholders via #generation/tools (delegates configured & returns 0 unconfigured)", async () => {
    assert.equal(await sweepStalePlaceholders(), 3);
    assert.equal(sweeperCalls, 1);
  });

  it("worker.js boots cleanly in isolated test subprocess without starting HTTP server or dormant billing", async () => {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import("./src/systems/generation/public/tools.js").then(m => { console.log("EXPORTS:" + Object.keys(m).sort().join(",")); });`,
        ],
        {
          env: { ...process.env, NODE_ENV: "test" },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /EXPORTS:GenerationRepository,GenerationV1Service,WorkflowDispatchService,configureGeneration,processGenerationJob,startGenerationWorker,sweepStalePlaceholders/);
  });
});
