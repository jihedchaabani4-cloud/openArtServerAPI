import { describe, it, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { db } from "../../../src/container.js";
import { MediaRepository, AssetMediaRepository, MediaWorkflowLifecycleService, MediaUploadService, persistExternalMedia, markMediaFailed } from "#workspace/tools";
import { StorageService } from "../../../src/systems/workspace/internal/media/storage/StorageService.js";
import { InMemoryStorageProvider } from "../../../src/systems/workspace/internal/media/storage/providers/InMemoryStorageProvider.js";
import { runReservationReaper } from "#billing/tools";

// ─── Source: siblingMediaCleanupBoundary.test.js ───
{
describe("Per-Run Media Cleanup Boundary Tests (AssetMediaRepository)", () => {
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
