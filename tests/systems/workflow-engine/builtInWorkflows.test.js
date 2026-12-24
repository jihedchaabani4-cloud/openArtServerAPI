import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  verifyInput,
  calculateCost,
  createWorkflowEngine,
  runWorkflow,
  WorkflowValidationError,
  WorkflowNotFoundError,
} from "#workflow-engine/tools";

function createBoundaryStubs(overrides = {}) {
  const llmCalls = [];
  const providerCalls = [];
  const savedCalls = [];
  const ownershipCalls = [];
  const primaryLookups = [];

  const adapters = {
    assertOwns: async (type, id, uid) => {
      ownershipCalls.push({ types: [type], resourceId: id, userId: uid });
      return true;
    },
    assertOwnsAny: async (types, id, uid) => {
      ownershipCalls.push({ types, resourceId: id, userId: uid });
      return true;
    },
    getMediaById: async (id) => ({
      id,
      url: `https://cdn.example.com/${id}.png`,
      width: 1024,
      height: 1024,
      status: "success",
    }),
    getMediaUrls: async (ids) =>
      ids.map((id) => ({
        mediaId: id,
        url: `https://cdn.example.com/${id}.png`,
        status: "success",
      })),
    getAssetPrimaryMedia: async (id) => {
      primaryLookups.push(id);
      return {
        id: `media-${id}`,
        mediaId: `media-${id}`,
        url: `https://cdn.example.com/${id}.png`,
        status: "success",
      };
    },
    getCharacterPromptContext: async ({ characterId }) => ({
      name: "Luna",
      description: "Silver-haired astronaut",
      traits: { suit: "white carbon" },
      referenceMediaUrls: [`https://cdn.example.com/${characterId}.png`],
    }),
    getElementPromptContext: async ({ elementIds }) => ({
      elements: elementIds.map((id) => ({
        id,
        name: "Solar Visor",
        description: "Reflective gold helmet visor",
        guidelines: "mirror finish",
        referenceMediaUrls: [`https://cdn.example.com/${id}.png`],
      })),
    }),
    completeMedia: async (args) => {
      savedCalls.push(args);
      return {
        id: args.mediaId,
        mediaId: args.mediaId,
        url: args.url,
        role: args.role,
        save_type: args.saveType,
        character_description: args.characterDescription,
        status: "success",
      };
    },
    ...(overrides.adapters || {}),
  };

  const nodeContext = {
    executeLLM: async (args) => {
      llmCalls.push(args);
      if (overrides.executeLLM) return overrides.executeLLM(args);
      return {
        content: `Enhanced: ${args.prompt}`,
        json: {
          is_safe: true,
          safety_reason: null,
          prompt: `Enhanced: ${args.prompt}`,
          character_description: `Bio: ${args.prompt}`,
        },
        model: "gemini-3.1-flash-lite",
      };
    },
    executeProvider: async (model, params) => {
      providerCalls.push({ model, params });
      if (overrides.executeProvider) return overrides.executeProvider(model, params);
      const ext = model.includes("video") || model.includes("ltx") || model.includes("kling") ? "mp4" : "png";
      return {
        assets: [{ url: `https://cdn.example.com/${model}-out.${ext}` }],
        metadata: { model, aspect_ratio: params.aspect_ratio || "16:9" },
      };
    },
    ...(overrides.nodeContext || {}),
  };

  return { adapters, nodeContext, llmCalls, providerCalls, savedCalls, ownershipCalls, primaryLookups };
}

describe("Built-in V3 Workflows End-to-End (#workflow-engine/tools)", () => {
  it("runs image-generation-v3 (and alias imageGeneration) end-to-end with text-only SKILL.md LLM and ownership toggle", async () => {
    const stubs = createBoundaryStubs();
    const res = await runWorkflow(
      "image-generation-v3",
      {
        prompt: "walking on Mars",
        model: "nano_banana_2_1",
        characters: ["char-luna"],
        elements: ["elem-visor"],
        parameters: { aspect_ratio: "16:9", resolution: "2k" },
        media_id: "media-img-v3",
      },
      { userId: "u-img", adapters: stubs.adapters, nodeContext: stubs.nodeContext }
    );

    assert.equal(res.status, "completed");
    assert.equal(res.workflowId, "image-generation-v3");
    assert.equal(res.wavesExecuted, 4);
    assert.equal(stubs.llmCalls.length, 1);
    assert.deepEqual(stubs.llmCalls[0].images, [], "base.llm must stay text-only");
    assert.equal(stubs.llmCalls[0].jsonMode, true);
    assert.equal(stubs.llmCalls[0].timeoutMs, 15000);
    for (const skill of ["system-safety", "translate", "image-generation"]) {
      assert.ok(stubs.llmCalls[0].systemInstruction.includes(`<skill name="${skill}">`));
    }
    assert.ok(
      stubs.llmCalls[0].systemInstruction.includes("[Reference Guide]") &&
        stubs.llmCalls[0].systemInstruction.includes("@Name")
    );
    assert.equal(stubs.providerCalls.length, 1);
    assert.equal(stubs.providerCalls[0].model, "nano_banana_2_1");
    assert.match(stubs.providerCalls[0].params.prompt, /^Enhanced:/);
    assert.equal(stubs.providerCalls[0].params.aspect_ratio, "16:9");
    assert.equal(stubs.providerCalls[0].params.resolution, "2k");
    assert.deepEqual(stubs.providerCalls[0].params.images, [
      "https://cdn.example.com/char-luna.png",
      "https://cdn.example.com/elem-visor.png",
    ]);
    assert.equal(stubs.savedCalls[0].role, "output");
    assert.equal(stubs.savedCalls[0].saveType, "workflow_output");
    assert.ok(stubs.ownershipCalls.length >= 1, "verify_ownership defaults to true (fail-closed)");

    // Alias + explicit verify_ownership: false skips duplicate ownership checks
    const skipStubs = createBoundaryStubs();
    const aliasRes = await runWorkflow(
      "imageGeneration",
      {
        prompt: "portrait",
        model: "nano_banana_2_1",
        characters: ["char-luna"],
        verify_ownership: false,
        media_id: "media-img-skip",
      },
      { userId: "u-img", adapters: skipStubs.adapters, nodeContext: skipStubs.nodeContext }
    );
    assert.equal(aliasRes.status, "completed");
    assert.equal(aliasRes.workflowId, "image-generation-v3");
    assert.equal(skipStubs.ownershipCalls.length, 0);
  });

  it("runs video-generation-v3 (and alias videoGeneration) with minimal inputs and mediaParameters resolution", async () => {
    const stubs = createBoundaryStubs();
    const res = await runWorkflow(
      "video-generation-v3",
      {
        prompt: "spaceship landing in slow motion",
        model: "ltx_2_3_fast",
        start_image_url: "https://cdn.example.com/start-frame.png",
        end_image_url: "https://cdn.example.com/end-frame.png",
        parameters: { duration: 10, aspect_ratio: "9:16", resolution: "1080p", generate_audio: true },
        media_id: "media-vid-v3",
      },
      { userId: "u-vid", adapters: stubs.adapters, nodeContext: stubs.nodeContext }
    );

    assert.equal(res.status, "completed");
    assert.equal(res.wavesExecuted, 4);
    assert.deepEqual(stubs.llmCalls[0].images, []);
    for (const skill of ["system-safety", "translate", "video-generation"]) {
      assert.ok(stubs.llmCalls[0].systemInstruction.includes(`<skill name="${skill}">`));
    }
    assert.equal(stubs.providerCalls[0].model, "ltx_2_3_fast");
    assert.equal(stubs.providerCalls[0].params.duration, 10);
    assert.equal(stubs.providerCalls[0].params.aspect_ratio, "9:16");
    assert.equal(stubs.providerCalls[0].params.resolution, "1080p");
    assert.equal(stubs.providerCalls[0].params.generate_audio, true);
    assert.equal(stubs.providerCalls[0].params.input_image, "https://cdn.example.com/start-frame.png");
    assert.equal(stubs.providerCalls[0].params.last_frame, "https://cdn.example.com/end-frame.png");
    assert.equal(stubs.savedCalls[0].role, "output");
    assert.equal(stubs.savedCalls[0].saveType, "video_output");

    // Minimal run injects no hardcoded duration/aspect_ratio/media fields
    const minStubs = createBoundaryStubs();
    const minRes = await runWorkflow(
      "videoGeneration",
      { prompt: "sunset timelapse", model: "ltx_2_3_fast", media_id: "media-vid-min" },
      { userId: "u-vid", adapters: minStubs.adapters, nodeContext: minStubs.nodeContext }
    );
    assert.equal(minRes.status, "completed");
    for (const key of ["duration", "aspect_ratio", "input_image", "last_frame", "input_video"]) {
      assert.equal(key in minStubs.providerCalls[0].params, false, `Must not inject ${key}`);
    }

    // mediaParameters resolves asset/workflow IDs in parameters.input_image & parameters.last_frame
    const mpStubs = createBoundaryStubs({
      adapters: {
        getAssetPrimaryMedia: async (id) => ({
          id: `m-${id}`,
          url: `https://cdn.example.com/resolved-${id}.png`,
          status: "success",
        }),
      },
    });
    const mpRes = await runWorkflow(
      "video-generation-v3",
      {
        prompt: "Camera transitions smoothly",
        model: "kling_3_0_pro",
        media_id: "media-vid-frames",
        parameters: { input_image: "asset-start", last_frame: "asset-end", duration: 5 },
      },
      { userId: "u-vid", adapters: mpStubs.adapters, nodeContext: mpStubs.nodeContext }
    );
    assert.equal(mpRes.status, "completed");
    assert.deepEqual(
      mpStubs.ownershipCalls.map((c) => c.resourceId),
      ["asset-start", "asset-end"]
    );
    assert.equal(mpStubs.providerCalls[0].params.input_image, "https://cdn.example.com/resolved-asset-start.png");
    assert.equal(mpStubs.providerCalls[0].params.last_frame, "https://cdn.example.com/resolved-asset-end.png");
    assert.equal(mpStubs.providerCalls[0].params.duration, 5);
  });

  it("runs character-sheet-v3 (and alias characterSheet) in 4 waves with description extraction and fallback", async () => {
    const stubs = createBoundaryStubs({
      executeLLM: async () => ({
        json: {
          is_safe: true,
          safety_reason: null,
          prompt: "3-view turnaround prompt of cyberpunk samurai",
          character_description: "Detailed visual bio of cyberpunk samurai",
        },
        model: "gemini-3.1-flash-lite",
      }),
    });

    const res = await runWorkflow(
      "character-sheet-v3",
      { prompt: "Cyberpunk samurai warrior", media_id: "media-sheet-1" },
      { userId: "u-char", adapters: stubs.adapters, nodeContext: stubs.nodeContext }
    );

    assert.equal(res.status, "completed");
    assert.equal(res.wavesExecuted, 4, "extract_character_description and generate_sheet share Wave 3");
    assert.deepEqual(stubs.llmCalls[0].images, []);
    for (const skill of ["system-safety", "translate", "character-sheet"]) {
      assert.ok(stubs.llmCalls[0].systemInstruction.includes(`<skill name="${skill}">`));
    }
    assert.equal(stubs.providerCalls[0].model, "gpt-image-2");
    assert.equal(stubs.providerCalls[0].params.aspect_ratio, "16:9");
    assert.equal(stubs.savedCalls[0].role, "sheet");
    assert.equal(stubs.savedCalls[0].saveType, "character_sheet");
    assert.equal(stubs.savedCalls[0].characterDescription, "Detailed visual bio of cyberpunk samurai");

    // Fallback: when character_description is omitted by LLM, uses llm_enrich.text
    const fbStubs = createBoundaryStubs({
      executeLLM: async () => ({
        json: {
          is_safe: true,
          safety_reason: null,
          prompt: "3-view turnaround for desert nomad scout",
        },
        model: "gemini-3.1-flash-lite",
      }),
    });
    const fbRes = await runWorkflow(
      "characterSheet",
      { prompt: "Desert nomad scout", media_id: "media-sheet-fb" },
      { userId: "u-char", adapters: fbStubs.adapters, nodeContext: fbStubs.nodeContext }
    );
    assert.equal(fbRes.status, "completed");
    assert.equal(fbStubs.savedCalls[0].characterDescription, "3-view turnaround for desert nomad scout");
  });

  it("runs image-edit-v3 (and aliases) with locked nano_banana_2_1, fixed params, and asset_id reference resolution", async () => {
    const sourceUrl = "https://cdn.example.com/primary-portrait.png";
    const stubs = createBoundaryStubs();

    const res = await runWorkflow(
      "image-edit-v3",
      {
        prompt: "Change jacket to red leather",
        source_image_url: sourceUrl,
        aspect_ratio: "3:4",
        references: [{ asset_id: "asset-ref-1" }, { type: "asset", id: "asset-ref-2" }],
        media_id: "media-edit-1",
        parameters: { resolution: "4k" }, // ignored — workflow fixes resolution/thinking_level/output_count
      },
      {
        userId: "u-edit",
        serverContext: { assetId: "asset-target-uuid-99" },
        adapters: stubs.adapters,
        nodeContext: stubs.nodeContext,
      }
    );

    assert.equal(res.status, "completed");
    assert.equal(res.workflowId, "image-edit-v3");
    assert.equal(res.wavesExecuted, 4);
    assert.ok(stubs.llmCalls[0].systemInstruction.includes('<skill name="image-edit">'));
    assert.deepEqual(stubs.primaryLookups.sort(), ["asset-ref-1", "asset-ref-2"]);
    assert.ok(stubs.ownershipCalls.every((c) => c.types.includes("asset")));
    assert.equal(stubs.providerCalls[0].model, "nano_banana_2_1");
    assert.equal(stubs.providerCalls[0].params.resolution, "1k");
    assert.equal(stubs.providerCalls[0].params.thinking_level, "medium");
    assert.equal(stubs.providerCalls[0].params.output_count, 1);
    assert.equal(stubs.providerCalls[0].params.aspect_ratio, "3:4");
    assert.deepEqual(stubs.providerCalls[0].params.images, [
      sourceUrl,
      "https://cdn.example.com/asset-ref-1.png",
      "https://cdn.example.com/asset-ref-2.png",
    ]);
    assert.equal(stubs.savedCalls[0].assetId, "asset-target-uuid-99");
    assert.equal(stubs.savedCalls[0].workflowId, "asset-target-uuid-99");

    // Alias check
    const aliasStubs = createBoundaryStubs();
    const aliasRes = await runWorkflow(
      "imageEdit",
      { prompt: "Add sunglasses", source_image_url: sourceUrl, media_id: "media-edit-alias" },
      { userId: "u-edit", adapters: aliasStubs.adapters, nodeContext: aliasStubs.nodeContext }
    );
    assert.equal(aliasRes.workflowId, "image-edit-v3");
  });

  it("runs zero-LLM image-relight-v3 and image-angles-v3 (and aliases) locked to nano_banana_2_1", async () => {
    const sourceUrl = "https://cdn.example.com/source-primary.png";
    const cases = [
      {
        id: "image-relight-v3",
        alias: "imageRelight",
        prompt: "Relight this image with a soft light (brightness 80%, color #FFD9A0).",
        expectMatch: /soft light.*#FFD9A0/,
      },
      {
        id: "image-angles-v3",
        alias: "imageAngles",
        prompt: "Move the camera relative to the current viewpoint (rotation -30 degrees, tilt 20 degrees).",
        expectMatch: /rotation -30 degrees, tilt 20 degrees/,
      },
    ];

    for (const c of cases) {
      const stubs = createBoundaryStubs();
      const res = await runWorkflow(
        c.id,
        {
          prompt: c.prompt,
          source_image_url: sourceUrl,
          media_id: `media-${c.id}`,
          parameters: { aspect_ratio: "16:9", resolution: "1k" },
        },
        { userId: "u-zero", adapters: stubs.adapters, nodeContext: stubs.nodeContext }
      );

      assert.equal(res.status, "completed");
      assert.equal(res.wavesExecuted, 3);
      assert.equal(stubs.llmCalls.length, 0, `${c.id} must be zero-LLM`);
      assert.equal(stubs.providerCalls[0].model, "nano_banana_2_1");
      assert.deepEqual(stubs.providerCalls[0].params.images, [sourceUrl]);
      assert.equal(stubs.providerCalls[0].params.aspect_ratio, "16:9");
      assert.match(stubs.providerCalls[0].params.prompt, c.expectMatch);
      assert.equal(stubs.savedCalls[0].mediaId, `media-${c.id}`);

      const aliasStubs = createBoundaryStubs();
      const aliasRes = await runWorkflow(
        c.alias,
        { prompt: c.prompt, source_image_url: sourceUrl, media_id: `media-${c.alias}` },
        { userId: "u-zero", adapters: aliasStubs.adapters, nodeContext: aliasStubs.nodeContext }
      );
      assert.equal(aliasRes.workflowId, c.id);
    }
  });

  it("runs zero-LLM 2-node image-remove-background-v3 for both direct and guided Bria models", async () => {
    const sourceUrl = "https://cdn.example.com/subject.png";
    const directStubs = createBoundaryStubs();
    const directRes = await runWorkflow(
      "remove-background",
      {
        model: "bria_remove_background_3_0",
        source_image_url: sourceUrl,
        media_id: "media-rmbg-direct",
        parameters: { preserve_alpha: true },
      },
      { userId: "u-rmbg", adapters: directStubs.adapters, nodeContext: directStubs.nodeContext }
    );

    assert.equal(directRes.status, "completed");
    assert.equal(directRes.workflowId, "image-remove-background-v3");
    assert.equal(directRes.wavesExecuted, 2);
    assert.equal(directStubs.llmCalls.length, 0);
    assert.equal(directStubs.providerCalls[0].model, "bria_remove_background_3_0");
    assert.equal(directStubs.providerCalls[0].params.input_image, sourceUrl);
    assert.equal(directStubs.providerCalls[0].params.preserve_alpha, true);
    assert.equal(directStubs.providerCalls[0].params.prompt, undefined);

    const guidedStubs = createBoundaryStubs();
    const guidedRes = await runWorkflow(
      "image-remove-background-v3",
      {
        model: "bria_remove_background_guided",
        prompt: "keep only the red sneaker",
        source_image_url: sourceUrl,
        media_id: "media-rmbg-guided",
        parameters: { preserve_alpha: false },
      },
      { userId: "u-rmbg", adapters: guidedStubs.adapters, nodeContext: guidedStubs.nodeContext }
    );

    assert.equal(guidedRes.status, "completed");
    assert.equal(guidedStubs.providerCalls[0].model, "bria_remove_background_guided");
    assert.equal(guidedStubs.providerCalls[0].params.input_image, sourceUrl);
    assert.equal(guidedStubs.providerCalls[0].params.prompt, "keep only the red sneaker");
    assert.equal(guidedStubs.providerCalls[0].params.preserve_alpha, false);
  });

  it("enforces declarative verifyInput rules across all 7 workflows without throwing", async () => {
    // 1. Unknown workflow
    const unknown = verifyInput("non-existent-wf", {});
    assert.equal(unknown.valid, false);
    assert.equal(unknown.errors[0].code, "USE_CASE_NOT_FOUND");

    // 2. Missing required inputs
    for (const [wfId, input, expectedMissing] of [
      ["image-generation-v3", {}, ["prompt"]],
      ["video-generation-v3", {}, ["prompt"]],
      ["character-sheet-v3", {}, ["prompt"]],
      ["image-edit-v3", {}, ["prompt", "source_image_url"]],
      ["image-relight-v3", {}, ["source_image_url"]],
      ["image-angles-v3", {}, ["source_image_url"]],
      ["image-remove-background-v3", {}, ["source_image_url"]],
    ]) {
      const res = verifyInput(wfId, input);
      assert.equal(res.valid, false, `${wfId} must reject missing required inputs`);
      assert.deepEqual(res.missing, expectedMissing, `${wfId} missing fields`);
    }

    // 3. Cross-task & systemOnly model rejections
    for (const [wfId, model, expectedCode] of [
      ["video-generation-v3", "topaz_upscale_video_creative", "MODEL_TASK_MISMATCH"],
      ["video-generation-v3", "cinema_studio_4", "MODEL_TASK_MISMATCH"],
      ["video-generation-v3", "gemini_2_0_flash", "MODEL_NOT_ALLOWED"],
      ["image-generation-v3", "ads_studio", "MODEL_TASK_MISMATCH"],
      ["image-generation-v3", "gemini_2_0_flash", "MODEL_NOT_ALLOWED"],
    ]) {
      const res = verifyInput(wfId, { prompt: "test", model });
      assert.equal(res.valid, false);
      assert.ok(res.errors.some((e) => e.code === expectedCode), `${wfId} + ${model} expected ${expectedCode}`);
    }

    // 4. Locked model workflows reject overrides and accept omitted or matching model
    for (const [wfId, lockedModel, baseInput] of [
      ["image-relight-v3", "nano_banana_2_1", { source_image_url: "https://cdn.example.com/s.png" }],
      ["image-angles-v3", "nano_banana_2_1", { source_image_url: "https://cdn.example.com/s.png" }],
      ["image-edit-v3", "nano_banana_2_1", { prompt: "edit", source_image_url: "https://cdn.example.com/s.png" }],
      ["character-sheet-v3", "gpt-image-2", { prompt: "hero" }],
    ]) {
      const override = verifyInput(wfId, { ...baseInput, model: "ltx_2_3_fast" });
      assert.equal(override.valid, false, `${wfId} must reject client model override`);
      assert.ok(override.errors.some((e) => e.code === "MODEL_LOCKED"));
      assert.equal(verifyInput(wfId, baseInput).valid, true, `${wfId} allows omitted model`);
      assert.equal(verifyInput(wfId, { ...baseInput, model: lockedModel }).valid, true, `${wfId} allows lockedModel`);
    }

    // 5. maxOutputs cap (batch_size / output_count > 1)
    const batchRes = verifyInput("image-generation-v3", {
      prompt: "Neon street",
      model: "nano_banana_2_1",
      parameters: { batch_size: 4 },
    });
    assert.equal(batchRes.valid, false);
    assert.ok(batchRes.errors.some((e) => e.code === "MAX_OUTPUTS_EXCEEDED" && e.field === "parameters.batch_size"));

    const countRes = verifyInput("video-generation-v3", {
      prompt: "Ocean waves",
      model: "kling_3_0_pro",
      parameters: { output_count: 2 },
    });
    assert.equal(countRes.valid, false);
    assert.ok(countRes.errors.some((e) => e.code === "MAX_OUTPUTS_EXCEEDED" && e.field === "parameters.output_count"));

    // 6. runWorkflow throws WorkflowValidationError before invoking any node or adapter
    const engine = createWorkflowEngine();
    await assert.rejects(
      () => engine.runWorkflow("video-generation-v3", { prompt: "Cinema shot", model: "cinema_studio_4", media_id: "m-rej" }),
      (err) => err instanceof WorkflowValidationError && err.code === "MODEL_TASK_MISMATCH"
    );
  });

  it("calculates accurate credits and fails closed on invalid or unknown models", () => {
    // Zero-LLM image-relight-v3 / image-angles-v3 tiers (10 / 18 / 28)
    for (const [resolution, expected] of [
      ["1k", 10],
      ["2k", 18],
      ["4k", 28],
    ]) {
      const quote = calculateCost("image-relight-v3", {
        prompt: "warm key light",
        source_image_url: "https://cdn.example.com/src.png",
        parameters: { resolution },
      });
      assert.equal(quote.totalCredits, expected);
      assert.equal(quote.breakdown.length, 3);
    }

    // image-edit-v3 locks cost at 1k (10) + llm (1) = 11 even if caller requests gpt_image_2 / 4k
    const editQuote = calculateCost("image-edit-v3", {
      model: "gpt_image_2",
      prompt: "Change jacket",
      source_image_url: "https://cdn.example.com/src.png",
      aspect_ratio: "3:4",
      parameters: { resolution: "4k" },
    });
    assert.equal(editQuote.totalCredits, 11);
    assert.equal(editQuote.breakdown.find((b) => b.nodeId === "generate_image")?.credits, 10);
    assert.equal(editQuote.breakdown.find((b) => b.nodeId === "llm_process")?.credits, 1);

    // video-generation-v3 tiers (+1 credit for llm_process)
    assert.equal(calculateCost("video-generation-v3", { model: "ltx_2_3_fast", prompt: "x" }).totalCredits, 17);
    assert.equal(
      calculateCost("video-generation-v3", { model: "ltx_2_3_fast", prompt: "x", parameters: { duration: 6 } }).totalCredits,
      13
    );
    assert.equal(
      calculateCost("video-generation-v3", { model: "ltx_2_3_fast", prompt: "x", parameters: { duration: 10 } }).totalCredits,
      21
    );
    assert.equal(
      calculateCost("video-generation-v3", {
        model: "seedance_2_5",
        prompt: "x",
        start_image_url: "https://cdn.example.com/start.png",
        end_image_url: "https://cdn.example.com/end.png",
        parameters: { duration: 10 },
      }).totalCredits,
      76
    );
    assert.equal(
      calculateCost("video-generation-v3", { model: "runway_gen4_5", prompt: "x", parameters: { duration: 5 } }).totalCredits,
      61
    );
    assert.equal(
      calculateCost("video-generation-v3", { model: "runway_gen4_5", prompt: "x", parameters: { duration: 10 } }).totalCredits,
      121
    );
    assert.equal(
      calculateCost("video-generation-v3", {
        model: "ltx_retake",
        prompt: "x",
        input_video_url: "https://cdn.example.com/in.mp4",
        parameters: { start_time: 0, duration: 4 },
      }).totalCredits,
      23
    );

    // Fail-closed on unknown workflow or unknown model
    assert.throws(() => calculateCost("no-such-wf", {}), WorkflowNotFoundError);
    assert.throws(
      () => calculateCost("image-generation-v3", { model: "non-existent-model-xyz", prompt: "x" }),
      /not found|Unknown model|UnknownModelFamilyError/i
    );
    assert.throws(
      () => calculateCost("video-generation-v3", { model: "non-existent-video-xyz", prompt: "x" }),
      /not found|Unknown model|UnknownModelFamilyError/i
    );
  });

  it("chains IMAGE_URL -> ARRAY and base.llm -> base.extract nested paths in declarative custom blueprints", async () => {
    const stubs = createBoundaryStubs({
      executeLLM: async () => ({
        json: {
          is_safe: true,
          safety_reason: null,
          shots: [{ prompt: "Rain-slick rooftop sprint" }, { prompt: "Alley leap" }],
        },
        model: "gemini-3.1-flash-lite",
      }),
      executeProvider: async (model, params) => ({
        assets: [{ url: `https://cdn.example.com/step-${stubs.providerCalls.length}.png` }],
        metadata: { model, prompt: params.prompt },
      }),
    });

    const bp = {
      id: "chained-storyboard-bp",
      nodes: [
        { id: "plan", type: "base.llm", inputs: { prompt: { fromInput: "prompt" }, skills: ["system-safety", "json-output"] } },
        {
          id: "pick_shot",
          type: "base.extract",
          inputs: { data: { fromNode: "plan", output: "json" }, path: "shots.0.prompt" },
        },
        {
          id: "gen_base",
          type: "base.image_generate",
          inputs: { model: "nano_banana_2_1", prompt: { fromNode: "pick_shot", output: "text" } },
        },
        {
          id: "gen_edit",
          type: "base.image_generate",
          inputs: {
            model: "nano_banana_2_1",
            prompt: "Add dramatic golden rim light",
            images: { fromNode: "gen_base", output: "image_url" },
            parameters: { aspect_ratio: "16:9" },
          },
        },
        {
          id: "save_media",
          type: "base.save_media",
          inputs: {
            media_id: { fromInput: "media_id" },
            asset_url: { fromNode: "gen_edit", output: "image_url" },
            final_prompt: { fromNode: "pick_shot", output: "text" },
          },
        },
      ],
    };

    const res = await runWorkflow(
      bp,
      { prompt: "Neo-noir chase", media_id: "media-chain-1" },
      { userId: "u-chain", adapters: stubs.adapters, nodeContext: stubs.nodeContext }
    );

    assert.equal(res.status, "completed");
    assert.equal(stubs.providerCalls.length, 2);
    assert.equal(stubs.providerCalls[0].params.prompt, "Rain-slick rooftop sprint");
    assert.equal("images" in stubs.providerCalls[0].params, false);
    assert.deepEqual(stubs.providerCalls[1].params.images, ["https://cdn.example.com/step-1.png"]);
    assert.equal(stubs.providerCalls[1].params.aspect_ratio, "16:9");
    assert.equal(stubs.savedCalls[0].url, "https://cdn.example.com/step-2.png");
    assert.equal(stubs.savedCalls[0].finalPrompt, "Rain-slick rooftop sprint");
  });
});
