/**
 * System 1: Generation — In-Place Image Edit Workflow, Chained Primary Preservation & Contract Tests
 *
 * Behavioral & boundary tests for:
 *   - `#generation/api` unified `generationsRouter` mount
 *   - Chained edit `is_primary = true` preservation across `appendMediaToAsset` -> `completeMedia`
 *   - `imageEditV3` 4-node DAG execution with `ResolveRefsNode` (characters, elements, asset references)
 *   - `getEditableImageModels()` task & parameter contract
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generationsRouter } from "#generation/api";
import { getEditableImageModels } from "../../../src/systems/generation/internal/services/imageEditContract.js";
import { appendMediaToAsset, completeMedia, AssetMediaRepository } from "#workspace/tools";
import { WorkflowExecutor } from "../../../src/systems/workflow-engine/internal/core/WorkflowExecutor.js";
import { createDefaultV3NodeRegistry } from "../../../src/systems/workflow-engine/internal/nodes/index.js";
import { imageEditV3 } from "../../../src/systems/workflow-engine/internal/workflows/imageEditV3.js";

describe("In-Place Image Edit Contracts, Chained Primary & imageEditV3 DAG", () => {
  it("generationsRouter mounts unified /v1/generations routes with auth and rate-limit middleware", () => {
    const routes = generationsRouter.stack
      .filter((layer) => layer.route)
      .map((layer) => ({
        path: layer.route.path,
        methods: Object.keys(layer.route.methods),
        handlersCount: layer.route.stack.length,
      }));

    const createRoute = routes.find((r) => r.path === "/" && r.methods.includes("post"));
    assert.ok(createRoute, "generationsRouter must register POST /");
    assert.ok(createRoute.handlersCount >= 2, "POST / must include rateLimit + controller");
    assert.ok(generationsRouter.stack.some((layer) => !layer.route), "generationsRouter must mount requireAuth");
  });

  it("preserves is_primary = true across appendMediaToAsset -> completeMedia so getPrimaryMedia still returns the completed edit for chained edits", async () => {
    const assetId = "asset-chained-edit-regression-1";
    const originalMediaId = "media-chained-orig-1";
    const editMediaId = "media-chained-edit-2";
    const assetMediaRepo = new AssetMediaRepository();
    const mediaStore = new Map();
    const editSettings = { light_type: "soft", brightness: 70, rotation: 30 };

    mediaStore.set(originalMediaId, {
      id: originalMediaId,
      project_id: "proj-1",
      step_id: "image_generation",
      url: "https://cdn.example.com/orig.png",
      status: "success",
      width: 1024,
      height: 1024,
    });
    await assetMediaRepo.linkMedia({
      assetId,
      mediaId: originalMediaId,
      role: "output",
      is_primary: true,
    });

    const mockMediaRepo = {
      createMedia: async (m) => {
        const record = { ...m };
        mediaStore.set(record.id, record);
        return record;
      },
      findById: async (id) => mediaStore.get(id) || null,
      updateFields: async (id, patch) => {
        const next = { ...(mediaStore.get(id) || { id }), ...patch };
        mediaStore.set(id, next);
        return next;
      },
    };

    const mockDb = {
      media: mockMediaRepo,
      assetMedia: assetMediaRepo,
    };

    // 1. Append new edit placeholder and promote to is_primary = true
    await appendMediaToAsset(mockDb, {
      assetId,
      mediaData: {
        id: editMediaId,
        project_id: "proj-1",
        step_id: "image_relight",
        url: null,
        width: 1024,
        height: 1024,
        generation_config: {
          prompt: "Relight scene with soft warm key light",
          model: "nano_banana_2_1",
          edit_type: "relight",
          source_media_id: originalMediaId,
          edit_settings: editSettings,
        },
      },
      setAsPrimary: true,
      initialStatus: "processing",
    });

    const primaryBeforeComplete = await assetMediaRepo.getPrimaryMedia(assetId);
    assert.equal(primaryBeforeComplete?.media_id, editMediaId);
    assert.equal(primaryBeforeComplete?.is_primary, true);

    // 2. Worker completes media via completeMedia({ assetId, role: "output" })
    const completed = await completeMedia({
      mediaId: editMediaId,
      url: "https://cdn.example.com/relight-result.png",
      finalPrompt: "Enhanced relight prompt",
      assetId,
      role: "output",
      mediaRepository: mockMediaRepo,
      assetMediaRepository: assetMediaRepo,
    });

    assert.equal(completed.status, "success");
    assert.equal(completed.url, "https://cdn.example.com/relight-result.png");

    const persisted = mediaStore.get(editMediaId);
    assert.equal(persisted.generation_config.source_media_id, originalMediaId);
    assert.equal(persisted.generation_config.edit_type, "relight");
    assert.deepEqual(persisted.generation_config.edit_settings, editSettings);
    assert.equal(persisted.generation_config.prompt_optimized, "Enhanced relight prompt");

    // 3. getPrimaryMedia(assetId) must STILL return the completed edit media with is_primary: true
    const primaryAfterComplete = await assetMediaRepo.getPrimaryMedia(assetId);
    assert.ok(primaryAfterComplete, "getPrimaryMedia must NOT return null after completeMedia");
    assert.equal(primaryAfterComplete.media_id, editMediaId);
    assert.equal(primaryAfterComplete.is_primary, true);
  });

  it("executes full 4-node imageEditV3 DAG resolving source image, characters, elements, and references without duplicate ownership calls", async () => {
    const assetId = "asset-edit-char-elem-1";
    const charId = "char-edit-1";
    const elemId = "elem-edit-1";
    const refAssetId = "asset-edit-ref-2";
    const userId = "user-edit-ce-1";

    const executor = new WorkflowExecutor(createDefaultV3NodeRegistry());
    let capturedGenerateImages = null;
    let workerOwnershipCalls = 0;

    const execResult = await executor.execute({
      workflow: imageEditV3,
      input: {
        workflow_id: assetId,
        media_id: "media-edit-placeholder-1",
        source_image_url: "https://cdn.example.com/workflows/wf-ce/primary.png",
        prompt: `Place <character:${charId}> holding <element:${elemId}> next to the lamp`,
        model: "nano_banana_2_1",
        references: [refAssetId],
        characters: [charId],
        elements: [elemId],
        parameters: { aspect_ratio: "1:1" },
        verify_ownership: false,
      },
      context: {
        userId,
        assertOwns: async () => {
          workerOwnershipCalls += 1;
          return true;
        },
        assertOwnsAny: async () => {
          workerOwnershipCalls += 1;
          return true;
        },
        getCharacterPromptContext: async ({ characterId }) => {
          if (characterId !== charId) throw new Error("Character not found");
          return {
            id: characterId,
            workflowId: characterId,
            name: "Nova",
            description: "Cyber courier",
            traits: { visor: "amber" },
            referenceMediaUrls: ["https://cdn.example.com/nova-sheet.png"],
          };
        },
        getElementPromptContext: async ({ elementIds }) => {
          if (!elementIds.includes(elemId)) throw new Error("Element not found");
          return {
            elements: [
              {
                id: elemId,
                workflowId: elemId,
                name: "Plasma Lantern",
                description: "Floating glass lantern",
                guidelines: "Warm cyan glow",
                referenceMediaUrls: ["https://cdn.example.com/lantern.png"],
              },
            ],
          };
        },
        getMediaUrls: async () => [],
        getAssetPrimaryMedia: async (id) =>
          id === refAssetId
            ? { mediaId: "m-ref-asset-2", url: "https://cdn.example.com/ref-wf-2.png", status: "success" }
            : null,
        executeLLM: async () => ({
          text: "Edit @image1 adding @Nova with @Plasma Lantern",
          json: { is_safe: true, prompt: "Edit @image1 adding @Nova with @Plasma Lantern" },
        }),
        executeProvider: async (model, params) => {
          capturedGenerateImages = params.images;
          assert.equal(model, "nano_banana_2_1");
          assert.equal(params.resolution, "1k");
          assert.equal(params.thinking_level, "medium");
          assert.equal(params.output_count, 1);
          assert.equal(params.aspect_ratio, "1:1");
          return {
            assets: [{ url: "https://cdn.example.com/edit-ce-result.png" }],
            metadata: { model: "nano_banana_2_1", provider: "runway" },
          };
        },
        completeMedia: async ({ mediaId, url }) => ({
          id: mediaId,
          url,
          status: "success",
        }),
        db: {
          media: {
            findById: async (id) => ({ id, workflow_id: assetId, status: "processing", generation_config: {} }),
            updateMedia: async (id, patch) => ({ id, ...patch }),
          },
          assetMedia: {
            isMediaLinkedToAsset: async () => true,
            linkMedia: async (l) => l,
          },
        },
      },
    });

    assert.equal(execResult.status, "completed");
    assert.equal(workerOwnershipCalls, 0, "worker ResolveRefsNode must perform 0 duplicate ownership calls when verify_ownership: false");
    const resolved = execResult.nodeOutputs.resolve_refs;
    assert.equal(resolved.status, "success");
    assert.deepEqual(resolved.reference_urls, [
      "https://cdn.example.com/workflows/wf-ce/primary.png",
      "https://cdn.example.com/nova-sheet.png",
      "https://cdn.example.com/lantern.png",
      "https://cdn.example.com/ref-wf-2.png",
    ]);
    assert.deepEqual(capturedGenerateImages, resolved.reference_urls);
    assert.match(resolved.prepared_prompt, /@Nova/);
    assert.match(resolved.prepared_prompt, /@Plasma Lantern/);
    assert.ok(!resolved.prepared_prompt.includes(`<character:${charId}>`));
    assert.ok(!resolved.prepared_prompt.includes(`<element:${elemId}>`));
  });

  it("getEditableImageModels() scopes to image_generation task and excludes ads_studio and image_layers models", () => {
    const editable = getEditableImageModels();
    const ids = new Set(editable.map((m) => m.id));

    assert.ok(editable.length > 0, "Expected at least one editable image_generation model");
    assert.ok(ids.has("nano_banana_2_1"), "Expected nano_banana_2_1 in editable image models");
    assert.equal(ids.has("ads_studio"), false, "ads_studio must be excluded from editable image models");
    assert.equal(ids.has("marketing_studio_image"), false, "marketing_studio_image must be excluded");
    assert.equal(ids.has("seedream_5_5_layers"), false, "seedream_5_5_layers must be excluded from editable image models");
    assert.equal(ids.has("seedream_5_pro_layers"), false, "seedream_5_pro_layers must be excluded");

    for (const model of editable) {
      assert.ok(model.tasks.includes("image_generation"), `Editable model "${model.id}" must belong to image_generation`);
      assert.ok(
        Boolean(model.parameters?.input_image || model.parameters?.images),
        `Editable model "${model.id}" must accept input_image or images`
      );
    }
  });
});
