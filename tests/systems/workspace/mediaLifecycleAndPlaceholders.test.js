import { describe, it, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { NodeRegistry } from "../../../src/systems/workflow-engine/internal/core/NodeRegistry.js";
import { ALL_V3_NODES, SaveMediaNode, createDefaultV3NodeRegistry } from "../../../src/systems/workflow-engine/internal/nodes/index.js";
import { ExecutionEngine } from "../../../src/systems/workflow-engine/internal/core/ExecutionEngine.js";
import { WorkflowExecutor } from "../../../src/systems/workflow-engine/internal/core/WorkflowExecutor.js";
import { GraphCompiler } from "../../../src/systems/workflow-engine/internal/core/GraphCompiler.js";
import { db } from "../../../src/container.js";
import { MediaRepository, AssetMediaRepository, MediaWorkflowLifecycleService, MediaUploadService, persistExternalMedia, markMediaFailed } from "#workspace/tools";
import { StorageService } from "../../../src/systems/workspace/internal/media/storage/StorageService.js";
import { InMemoryStorageProvider } from "../../../src/systems/workspace/internal/media/storage/providers/InMemoryStorageProvider.js";
import { runReservationReaper } from "#billing/tools";

// ─── Source: mediaPersistenceFailureBoundary.test.js ───
{
describe("Media Persistence Failure Boundary Tests (V3 Nodes & Executor)", () => {
  let originalFindByWorkflow;
  let originalUpdateMedia;
  let originalCreateMedia;
  let originalUpdateCharacter;

  beforeEach(() => {
    originalFindByWorkflow = db.media?.findByWorkflow;
    originalUpdateMedia = db.media?.updateMedia;
    originalCreateMedia = db.media?.createMedia;
    originalUpdateCharacter = db.characters?.updateCharacter;
  });

  afterEach(() => {
    if (db.media) {
      db.media.findByWorkflow = originalFindByWorkflow;
      db.media.updateMedia = originalUpdateMedia;
      db.media.createMedia = originalCreateMedia;
    }
    if (db.characters) {
      db.characters.updateCharacter = originalUpdateCharacter;
    }
  });

  it("TEST 1: SaveMediaNode throws when DB update fails (never swallows persistence failure)", async () => {
    db.media.updateMedia = async () => {
      throw new Error("Connection terminated unexpectedly during UPDATE");
    };

    await assert.rejects(
      async () => {
        await SaveMediaNode.execute(
          {
            media_id: "media-placeholder-1",
            asset_url: "https://storage.example.com/asset.png",
            final_prompt: "A cinematic portrait",
          },
          { db }
        );
      },
      (err) => {
        assert.match(err.message, /Connection terminated unexpectedly/i);
        return true;
      },
      "Expected SaveMediaNode to throw when DB update fails"
    );
  });

  it("TEST 2: WorkflowExecutor fails the run when terminal SaveMediaNode persistence fails (never marks completed)", async () => {
    const registry = createDefaultV3NodeRegistry();
    const executor = new WorkflowExecutor(registry);

    const workflow = {
      id: "wf-test-persist",
      nodes: [
        {
          id: "save_node",
          type: "base.save_media",
          inputs: {
            media_id: { fromInput: "media_id" },
            asset_url: "https://storage.example.com/generated.png",
            final_prompt: { fromInput: "prompt" },
          },
        },
      ],
    };

    db.media.updateMedia = async () => {
      throw new Error("PostgreSQL write deadlock");
    };

    await assert.rejects(
      async () => {
        await executor.execute({
          workflow,
          input: { media_id: "placeholder-999", prompt: "A cinematic portrait" },
          context: { db },
        });
      },
      (err) => {
        assert.strictEqual(err.nodeId, "save_node");
        assert.match(err.message, /PostgreSQL write deadlock/i);
        return true;
      }
    );
  });

  it("TEST 3: SaveMediaNode throws when external persistence fails", async () => {
    await assert.rejects(
      async () => {
        await SaveMediaNode.execute(
          {
            media_id: "media-char-123",
            asset_url: "https://storage.example.com/sheet.png",
            character_description: "Updated character personality description",
          },
          {
            db,
            persistExternalMedia: async () => {
              throw new Error("Storage upload failed during external media persistence");
            },
          }
        );
      },
      (err) => {
        assert.match(err.message, /Storage upload failed/i);
        return true;
      },
      "Expected SaveMediaNode to throw when persistence fails"
    );
  });

  it("TEST 4: WorkflowExecutor fails fast on single attempt without automatic retries", async () => {
    const registry = new NodeRegistry();
    registry.registerAll(ALL_V3_NODES);
    registry.register({
      type: "custom.transient_save_test",
      OUTPUT_NODE: true,
      INPUT_TYPES: {
        required: {
          media_id: { type: "STRING" },
          asset_url: { type: "STRING" },
        },
      },
      RETURN_TYPES: { saved_media: "JSON" },
      async execute(inputs, ctx) {
        return SaveMediaNode.execute(inputs, ctx);
      },
    });
    registry.freeze();

    const executor = new WorkflowExecutor(registry);
    const workflow = {
      id: "wf-test-persist-fail-fast",
      nodes: [
        {
          id: "fail_fast_node",
          type: "custom.transient_save_test",
          inputs: {
            media_id: { fromInput: "media_id" },
            asset_url: "https://storage.example.com/generated-retry.png",
          },
        },
      ],
    };

    let attemptsCount = 0;
    db.media.updateMedia = async (id, patch) => {
      attemptsCount++;
      const err = new Error("Transient connection timeout on attempt 1");
      err.retryable = true;
      throw err;
    };

    await assert.rejects(
      () =>
        executor.execute({
          workflow,
          input: { media_id: "placeholder-retry" },
          context: { db },
        }),
      /Transient connection timeout on attempt 1/
    );

    assert.strictEqual(attemptsCount, 1, "Fail-fast executor must stop after attempt 1 without retrying");
  });
});
}

// ─── Source: siblingMediaCleanupBoundary.test.js ───
{
describe("Per-Run Media Cleanup & Cycle Boundary Tests (ExecutionEngine & GraphCompiler)", () => {
  let originalFindByWorkflow;
  let originalUpdateMedia;
  let originalFailPendingMediaByWorkflow;

  let mediaRecords = [];
  let updatedCalls = [];

  beforeEach(() => {
    mediaRecords = [];
    updatedCalls = [];

    originalFindByWorkflow = db.media?.findByWorkflow;
    originalUpdateMedia = db.media?.updateMedia;
    originalFailPendingMediaByWorkflow = db.media?.failPendingMediaByWorkflow;
  });

  afterEach(() => {
    if (db.media) {
      db.media.findByWorkflow = originalFindByWorkflow;
      db.media.updateMedia = originalUpdateMedia;
      db.media.failPendingMediaByWorkflow = originalFailPendingMediaByWorkflow;
    }
  });

  const attachMediaHook = (engine) => {
    engine.onFailure(({ input, serverContext, errorMessage }) => {
      const ids = [...new Set([
        ...(Array.isArray(serverContext?.mediaIds) ? serverContext.mediaIds : []),
        ...(Array.isArray(input?.serverMediaIds) ? input.serverMediaIds : []),
        input?.media_id,
      ].filter(Boolean))];
      for (const mediaId of ids) {
        const record = mediaRecords.find((m) => m.id === mediaId);
        if (record) Object.assign(record, { status: "failed", error_message: errorMessage });
        updatedCalls.push({ id: mediaId, status: "failed", error_message: errorMessage });
      }
    });
  };

  it("TEST 1: ExecutionEngine failure fails ONLY this run's target mediaId and leaves sibling processing/pending & completed media untouched", async () => {
    const workflowId = "wf-sibling-test-1";

    mediaRecords = [
      { id: "media-1", workflow_id: workflowId, step_id: "step-1", status: "processing" },
      { id: "media-2", workflow_id: workflowId, step_id: "step-2", status: "pending" },
      { id: "media-3", workflow_id: workflowId, step_id: "step-3", status: "processing" },
      { id: "media-4", workflow_id: workflowId, step_id: "step-4", status: "completed", url: "https://example.com/ok.png" },
    ];

    const engine = new ExecutionEngine();
    attachMediaHook(engine);

    const failingWorkflow = {
      id: "wf-sibling-v3",
      nodes: [
        {
          id: "failing_save",
          type: "base.save_media",
          inputs: {
            media_id: { fromInput: "media_id" },
            // Missing required asset_url causes validation failure
          },
        },
      ],
    };

    await assert.rejects(
      async () => {
        await engine.runWorkflow(
          failingWorkflow,
          {
            workflow_id: workflowId,
            serverWorkflowId: workflowId,
            media_id: "media-1",
          },
          { userId: "user-sibling-1" }
        );
      }
    );

    const m1 = mediaRecords.find((m) => m.id === "media-1");
    const m2 = mediaRecords.find((m) => m.id === "media-2");
    const m3 = mediaRecords.find((m) => m.id === "media-3");
    const m4 = mediaRecords.find((m) => m.id === "media-4");

    assert.strictEqual(m1.status, "failed", "media-1 (this run's target) must be failed");
    assert.strictEqual(m2.status, "pending", "sibling media-2 on shared workflow must remain untouched");
    assert.strictEqual(m3.status, "processing", "sibling media-3 on shared workflow must remain untouched");
    assert.strictEqual(m4.status, "completed", "CRITICAL: media-4 (completed) must NOT be overwritten!");
  });

  it("TEST 2: ExecutionEngine.execute failure fails ONLY this run's serverMediaIds and preserves sibling processing & completed media", async () => {
    const workflowId = "wf-sibling-usecase-1";
    mediaRecords = [
      { id: "m-proc-1", workflow_id: workflowId, status: "processing" },
      { id: "m-proc-2", workflow_id: workflowId, status: "processing" },
      { id: "m-pend-3", workflow_id: workflowId, status: "pending" },
      { id: "m-succ-4", workflow_id: workflowId, status: "completed", url: "https://example.com/done.png" },
    ];

    const engine = new ExecutionEngine();
    attachMediaHook(engine);

    engine.executor = {
      execute: async () => {
        const err = new Error("Pipeline crashed unexpectedly");
        err.code = "CRASH";
        throw err;
      },
    };

    await assert.rejects(
      async () => {
        await engine.runWorkflow(
          "image-generation-v3",
          {
            prompt: "test prompt",
            workflow_id: workflowId,
            media_id: "m-proc-1",
            serverMediaIds: ["m-proc-1"],
          },
          { userId: "user-victim-1" }
        );
      },
      /Pipeline crashed unexpectedly/i
    );

    assert.strictEqual(mediaRecords.find((m) => m.id === "m-proc-1").status, "failed");
    assert.strictEqual(mediaRecords.find((m) => m.id === "m-proc-2").status, "processing", "Sibling execution media must not be wiped");
    assert.strictEqual(mediaRecords.find((m) => m.id === "m-pend-3").status, "pending", "Sibling pending media must not be wiped");
    assert.strictEqual(mediaRecords.find((m) => m.id === "m-succ-4").status, "completed", "Terminal completed status must not be modified");
  });

  it("TEST 3: GraphCompiler cycle detection in ExecutionEngine fails this run's placeholder media via onFailure hook", async () => {
    const workflowId = "wf-deadlock-1";

    mediaRecords = [
      { id: "deadlock-m-1", workflow_id: workflowId, status: "processing" },
      { id: "deadlock-m-2", workflow_id: workflowId, status: "pending" },
      { id: "deadlock-m-3", workflow_id: workflowId, status: "completed", url: "https://example.com/ok.png" },
    ];

    let hookFired = false;
    const engine = new ExecutionEngine();
    attachMediaHook(engine);
    engine.onFailure(() => {
      hookFired = true;
    });

    const cyclicWorkflow = {
      id: "wf-cyclic-v3",
      nodes: [
        {
          id: "nodeA",
          type: "base.resolve_references",
          inputs: {
            prompt: { fromNode: "nodeB", output: "prepared_prompt" },
          },
        },
        {
          id: "nodeB",
          type: "base.resolve_references",
          inputs: {
            prompt: { fromNode: "nodeA", output: "prepared_prompt" },
          },
        },
        {
          id: "save",
          type: "base.save_media",
          inputs: {
            media_id: "deadlock-m-1",
            asset_url: "https://example.com/out.png",
            final_prompt: { fromNode: "nodeA", output: "prepared_prompt" },
          },
        },
      ],
    };

    await assert.rejects(
      async () => {
        await engine.runWorkflow(
          cyclicWorkflow,
          {
            workflow_id: workflowId,
            serverWorkflowId: workflowId,
            media_id: "deadlock-m-1",
          },
          { userId: "user-deadlock-1" }
        );
      },
      /Circular dependency/i
    );

    assert.strictEqual(hookFired, true, "onFailure hook must fire on cyclic graph failure");

    const m1 = mediaRecords.find((m) => m.id === "deadlock-m-1");
    const m2 = mediaRecords.find((m) => m.id === "deadlock-m-2");
    const m3 = mediaRecords.find((m) => m.id === "deadlock-m-3");

    assert.strictEqual(m1.status, "failed", "Cyclic graph failure must fail this run's target media");
    assert.strictEqual(m2.status, "pending", "Sibling pending media on shared workflow must stay isolated");
    assert.strictEqual(m3.status, "completed", "Cyclic graph failure must NOT modify completed media");
  });

  it("TEST 4: AssetMediaRepository.failPendingMediaByAsset constructs atomic SQL query on asset_media with status filter", async () => {
    const capturedTables = [];
    let capturedUpdates = null;
    let capturedEq = [];
    let capturedIn = [];

    const mockSupabase = {
      from: (table) => {
        capturedTables.push(table);
        if (table === "asset_media") {
          return {
            select: () => ({
              eq: async (col, val) => {
                capturedEq.push({ col, val });
                return {
                  data: [{ media_id: "m1" }, { media_id: "m2" }],
                  error: null,
                };
              },
            }),
          };
        }
        return {
          update: (fields) => {
            capturedUpdates = fields;
            const chain = {
              in: (inCol, inVals) => {
                capturedIn.push({ inCol, inVals });
                return chain;
              },
              select: async () => ({
                data: [{ id: "m1", status: "failed" }, { id: "m2", status: "failed" }],
                error: null,
              }),
            };
            return chain;
          },
        };
      },
    };

    const repo = new AssetMediaRepository();
    repo.client = () => mockSupabase;

    const result = await repo.failPendingMediaByAsset("wf-atomic-1", "Generation timed out");

    assert.deepStrictEqual(capturedTables, ["asset_media", "media"]);
    assert.strictEqual(capturedUpdates.status, "failed");
    assert.strictEqual(capturedUpdates.error_message, "Generation timed out");
    assert.deepStrictEqual(capturedEq, [{ col: "asset_id", val: "wf-atomic-1" }]);
    assert.deepStrictEqual(capturedIn, [
      { inCol: "id", inVals: ["m1", "m2"] },
      { inCol: "status", inVals: ["processing", "pending"] },
    ]);
    assert.strictEqual(result.length, 2);
  });

  it("TEST 5: MediaRepository.failPendingMediaByIds atomically fails only processing/pending rows in public.media", async () => {
    let capturedTable = null;
    let capturedUpdates = null;
    const capturedIn = [];

    const repo = new MediaRepository({
      from: (table) => {
        capturedTable = table;
        return {
          update: (fields) => {
            capturedUpdates = fields;
            const chain = {
              in: (inCol, inVals) => {
                capturedIn.push({ inCol, inVals });
                return chain;
              },
              select: async () => ({
                data: [{ id: "m1", status: "failed", error_message: "Timed out" }],
                error: null,
              }),
            };
            return chain;
          },
        };
      },
    });

    assert.deepStrictEqual(await repo.failPendingMediaByIds([]), []);
    assert.strictEqual(capturedTable, null);

    const updated = await repo.failPendingMediaByIds(["m1", "m2", "m1"], "Timed out");
    assert.strictEqual(capturedTable, "media");
    assert.deepStrictEqual(capturedUpdates, { status: "failed", error_message: "Timed out" });
    assert.deepStrictEqual(capturedIn, [
      { inCol: "id", inVals: ["m1", "m2"] },
      { inCol: "status", inVals: ["processing", "pending"] },
    ]);
    assert.strictEqual(updated.length, 1);
  });
});
}

// ─── Source: staleProcessingMediaReaper.test.js ───
{
describe("Ticket 05: Stale processing media reaper", () => {
  it("MediaWorkflowLifecycleService.sweepStalePlaceholders sweeps placeholders older than cutoff", async () => {
    const updatedMedia = [];
    const mockDb = {
      media: {
        findStalePlaceholders: async () => [
          { id: "m-stale-1", status: "processing", create_time: "2026-01-01T00:00:00Z" },
          { id: "m-stale-2", status: "processing", create_time: "2026-01-01T01:00:00Z" },
        ],
        updateFields: async (id, fields) => {
          updatedMedia.push({ id, fields });
          return { id, ...fields };
        },
      },
    };

    const service = new MediaWorkflowLifecycleService({ db: mockDb });
    const swept = await service.sweepStalePlaceholders({ maxAgeMinutes: 30 });

    assert.equal(swept, 2, "Should sweep 2 stale placeholders");
    assert.equal(updatedMedia.length, 2);
    assert.equal(updatedMedia[0].id, "m-stale-1");
    assert.equal(updatedMedia[0].fields.status, "failed");
    assert.match(updatedMedia[0].fields.error_message, /timed out/i);
  });

  it("runReservationReaper invokes sweepStalePlaceholders when available", async () => {
    let sweepCalled = false;
    const mockWallet = {
      reapExpiredHolds: async () => [],
    };
    const mockLifecycle = {
      failForExpiredHold: async () => true,
      sweepStalePlaceholders: async () => {
        sweepCalled = true;
        return 1;
      },
    };

    await runReservationReaper({
      walletService: mockWallet,
      lifecycleService: mockLifecycle,
    });

    assert.equal(sweepCalled, true, "runReservationReaper must call sweepStalePlaceholders");
  });
});
}

// ─── Base 2: Multimodal Audio Persistence & markMediaFailed Terminal-Success Guard ───
{
function buildSyntheticWavForPersist({ sampleRate = 16000, channels = 1, bitsPerSample = 16, durationMs = 500 } = {}) {
  const bytesPerSample = bitsPerSample / 8;
  const numSamples = Math.round((sampleRate * durationMs) / 1000);
  const dataSize = numSamples * channels * bytesPerSample;
  const byteRate = sampleRate * channels * bytesPerSample;
  const blockAlign = channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize, 0);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

describe("Base 2: Audio persistExternalMedia, MediaRepository metadata & markMediaFailed terminal-success guard", () => {
  it("persistExternalMedia({ saveType: 'audio_output' }) stores WAV in audio_outputs and preserves media_type: 'audio', width: null, height: null", async () => {
    const provider = new InMemoryStorageProvider({
      bucketName: "generated_images",
      baseUrl: "https://cdn.example.com/storage/v1/object/public",
    });
    const storageService = new StorageService("generated_images", provider);
    const uploadService = new MediaUploadService({ storageService });
    const wavBuf = buildSyntheticWavForPersist({ durationMs: 500 });

    const persistedUpdates = [];
    const mockMediaRepo = {
      async findById(id) {
        return { id, status: "processing", width: null, height: null, media_type: "audio" };
      },
      async updateMedia(id, patch) {
        persistedUpdates.push({ id, patch });
        return { id, ...patch };
      },
    };
    const mockAssetMediaRepo = {
      async isMediaLinkedToAsset() {
        return true;
      },
    };

    const result = await persistExternalMedia({
      mediaId: "audio-media-1",
      source: wavBuf,
      userId: "user-audio-persist",
      saveType: "audio_output",
      mediaRepository: mockMediaRepo,
      assetMediaRepository: mockAssetMediaRepo,
      uploadService,
    });

    assert.equal(persistedUpdates.length, 1);
    const { patch } = persistedUpdates[0];
    assert.match(patch.url, /\/user-audio-persist\/audio_outputs\/\d+_[a-f0-9]+\.wav$/);
    assert.equal(patch.status, "success");
    assert.equal(patch.media_type, "audio");
    assert.equal(patch.width, null, "Audio media must persist width: null (never 1024)");
    assert.equal(patch.height, null, "Audio media must persist height: null (never 1024)");
    assert.equal(patch.duration_ms, 500);
    assert.equal(patch.has_audio, true);
    assert.equal(patch.codec, "pcm");
    assert.equal(patch.mime_type, "audio/wav");
    assert.equal(patch.file_size, wavBuf.length);

    assert.equal(result.media_type, "audio");
    assert.equal(result.width, null);
    assert.equal(result.height, null);
    assert.equal(result.ratio, null);
    assert.equal(result.duration_ms, 500);
    assert.equal(result.codec, "pcm");
  });

  it("MediaRepository.createMedia packs width/height and modality metadata into metadata jsonb without top-level dropped columns", async () => {
    const insertedPayloads = [];
    const repo = new MediaRepository({
      from(table) {
        assert.equal(table, "media");
        return {
          insert(payload) {
            insertedPayloads.push(payload);
            return {
              select() {
                return {
                  async single() {
                    return { data: { id: `m-${insertedPayloads.length}`, ...payload }, error: null };
                  },
                };
              },
            };
          },
        };
      },
    });

    const audioRow = await repo.createMedia({
      project_id: "proj-1",
      step_id: "audio_generation",
      url: "https://cdn.example.com/u1/audio_outputs/clip.wav",
      width: null,
      height: null,
      media_type: "audio",
      duration_ms: 1200,
      has_audio: true,
      codec: "pcm",
      mime_type: "audio/wav",
      file_size: 48044,
    });

    assert.equal(audioRow.width, null);
    assert.equal(audioRow.height, null);
    assert.equal(audioRow.media_type, "audio");
    assert.equal(audioRow.duration_ms, 1200);
    assert.equal(audioRow.codec, "pcm");

    assert.equal(insertedPayloads[0].media_type, "audio");
    assert.equal(insertedPayloads[0].mime_type, "audio/wav");
    assert.equal(insertedPayloads[0].file_size, 48044);
    assert.equal("width" in insertedPayloads[0], false, "width must live inside metadata jsonb, not as a top-level DB column");
    assert.equal("height" in insertedPayloads[0], false, "height must live inside metadata jsonb, not as a top-level DB column");
    assert.equal("duration_ms" in insertedPayloads[0], false, "duration_ms must live inside metadata jsonb");
    assert.deepEqual(insertedPayloads[0].metadata, {
      duration_ms: 1200,
      has_audio: true,
      codec: "pcm",
    });

    const imageRow = await repo.createMedia({
      project_id: "proj-1",
      step_id: "upload",
      url: "https://cdn.example.com/u1/uploads/img.png",
    });

    const minimalPayload = insertedPayloads[1];
    assert.equal("width" in minimalPayload, false);
    assert.equal("height" in minimalPayload, false);
    assert.equal("duration_ms" in minimalPayload, false);
    assert.equal("fps" in minimalPayload, false);
    assert.equal("codec" in minimalPayload, false);
    assert.deepEqual(minimalPayload.metadata, { width: 1024, height: 1024 });
    assert.equal(imageRow.width, 1024);
    assert.equal(imageRow.height, 1024);
  });

  it("MediaRepository.updateFields packs modality metadata updates into metadata jsonb without top-level dropped columns", async () => {
    const updatedPayloads = [];
    const existingRow = {
      id: "m-video-1",
      project_id: "proj-1",
      step_id: "video_generation",
      media_type: "video",
      status: "processing",
      metadata: { width: 1280, height: 720 },
    };

    const repo = new MediaRepository({
      from(table) {
        assert.equal(table, "media");
        return {
          select() {
            return {
              eq(_col, id) {
                return {
                  async maybeSingle() {
                    return { data: id === existingRow.id ? existingRow : null, error: null };
                  },
                };
              },
            };
          },
          update(fields) {
            updatedPayloads.push(fields);
            return {
              eq() {
                return {
                  select() {
                    return {
                      async single() {
                        return { data: { ...existingRow, ...fields }, error: null };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
    });

    const updated = await repo.updateFields("m-video-1", {
      url: "https://cdn.example.com/out.mp4",
      status: "success",
      duration_ms: 5000,
      fps: 24,
      has_audio: true,
      codec: "avc1",
    });

    assert.equal(updatedPayloads.length, 1);
    const dbPatch = updatedPayloads[0];
    assert.equal("width" in dbPatch, false);
    assert.equal("height" in dbPatch, false);
    assert.equal("duration_ms" in dbPatch, false);
    assert.equal("fps" in dbPatch, false);
    assert.deepEqual(dbPatch.metadata, {
      width: 1280,
      height: 720,
      duration_ms: 5000,
      fps: 24,
      has_audio: true,
      codec: "avc1",
    });
    assert.equal(updated.width, 1280);
    assert.equal(updated.height, 720);
    assert.equal(updated.duration_ms, 5000);
    assert.equal(updated.fps, 24);
    assert.equal(updated.codec, "avc1");
  });

  it("markMediaFailed refuses to overwrite a terminal status === 'success' row while still failing processing rows", async () => {
    const rows = new Map([
      ["m-success", { id: "m-success", status: "success", url: "https://cdn.example.com/done.png", error_message: null }],
      ["m-processing", { id: "m-processing", status: "processing", url: null, error_message: null }],
    ]);

    const neqCalls = [];
    const repo = new MediaRepository({
      from(table) {
        assert.equal(table, "media");
        return {
          select() {
            return {
              eq(_col, id) {
                return {
                  async maybeSingle() {
                    return { data: rows.get(id) ?? null, error: null };
                  },
                };
              },
            };
          },
          update(fields) {
            let targetId = null;
            let notStatus = null;
            const chain = {
              eq(col, val) {
                if (col === "id") targetId = val;
                return chain;
              },
              neq(col, val) {
                if (col === "status") {
                  notStatus = val;
                  neqCalls.push({ col, val, targetId });
                }
                return chain;
              },
              select() {
                return {
                  async maybeSingle() {
                    const existing = rows.get(targetId);
                    if (!existing || existing.status === notStatus) {
                      return { data: null, error: null };
                    }
                    const updated = { ...existing, ...fields };
                    rows.set(targetId, updated);
                    return { data: updated, error: null };
                  },
                };
              },
            };
            return chain;
          },
        };
      },
    });

    // 1. DTO signature via #workspace/tools must refuse to overwrite status === "success"
    const skippedRes = await markMediaFailed({
      mediaId: "m-success",
      errorCode: "LATE_NODE_FAIL",
      errorMessage: "Downstream node failed",
      mediaRepository: repo,
    });
    assert.equal(skippedRes.status, "success");
    assert.equal(skippedRes.skipped, true);
    assert.equal(rows.get("m-success").status, "success");
    assert.equal(rows.get("m-success").error_message, null);

    // 2. Legacy positional signature must also refuse to overwrite status === "success"
    const legacySkipped = await markMediaFailed({ media: repo }, "m-success", "Late crash");
    assert.equal(legacySkipped.status, "success");
    assert.equal(rows.get("m-success").status, "success");

    // 3. Direct SQL guard in MediaRepository.failMediaIfNotSuccess enforces .neq("status", "success")
    const directGuard = await repo.failMediaIfNotSuccess("m-success", "Should not overwrite");
    assert.equal(directGuard, null);
    assert.equal(rows.get("m-success").status, "success");
    assert.ok(neqCalls.some((c) => c.col === "status" && c.val === "success" && c.targetId === "m-success"));

    // 4. MediaWorkflowLifecycleService._failMedia also refuses to overwrite terminal success
    const lifecycle = new MediaWorkflowLifecycleService({ db: { media: repo } });
    const lifecycleResult = await lifecycle._failMedia("m-success", "Hold expired after completion");
    assert.equal(lifecycleResult, false);
    assert.equal(rows.get("m-success").status, "success");

    // 5. Processing row IS marked failed cleanly
    const failedRes = await markMediaFailed({
      mediaId: "m-processing",
      errorCode: "PROVIDER_FAIL",
      errorMessage: "Upstream failed",
      mediaRepository: repo,
    });
    assert.equal(failedRes.status, "failed");
    assert.equal(rows.get("m-processing").status, "failed");
    assert.equal(rows.get("m-processing").error_message, "Upstream failed");
  });
});
}
after(() => {
  setTimeout(() => process.exit(0), 100);
});
