/**
 * End-to-End Public-Seam Verification of `scripts/flows/generate-image.flow.json`
 * (`platform_generate_image` — composed 100% from built-in Base Nodes).
 *
 * Strictly Rule R20 compliant: imports ONLY `#flow-engine/tools`, `#models/tools`,
 * `node:*`, `tests/helpers/*`, and the pure JSON flow blueprint.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getCatalog, getModelSchema, validateModelInputs } from "#models/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";
import generateImageFlow from "../../../scripts/flows/generate-image.flow.json" with { type: "json" };

function createImageHarness({ runModelImpl, safetyImpl, workspaceOverrides = {} } = {}) {
  const modelCalls = [];
  const llmCalls = [];
  const workspaceCalls = [];

  const models = {
    getCatalog,
    getModelSchema,
    validateModelInputs,
    async runModel(req) {
      if (req.modelId === "gemini_3_1_flash_lite") {
        llmCalls.push(req);
        if (typeof safetyImpl === "function") {
          return safetyImpl(req, llmCalls.length);
        }
        return {
          text: JSON.stringify({ safe: true, reason: "" }),
          durationMs: 80,
        };
      }
      modelCalls.push(req);
      if (typeof runModelImpl === "function") {
        return runModelImpl(req, modelCalls.length);
      }
      return {
        images: [{ url: `https://provider.cdn/image/${req.modelId}-out.png` }],
        durationMs: 650,
      };
    },
  };

  const workspace = {
    async getCharacterPromptContext({ characterId, userId }) {
      workspaceCalls.push({ op: "character", characterId, userId });
      return {
        id: characterId,
        name: "Aria",
        description: "futuristic pilot",
        traits: ["silver jacket"],
        referenceMediaUrls: ["https://cdn.example.com/chars/aria.png"],
      };
    },
    async getElementPromptContext({ elementIds, userId }) {
      workspaceCalls.push({ op: "elements", elementIds, userId });
      return {
        elements: elementIds.map((id) => ({
          id,
          name: "Hoverbike",
          description: "neon cyber bike",
          guidelines: "keep sleek silhouette",
          referenceMediaUrls: ["https://cdn.example.com/elems/bike.png"],
        })),
      };
    },
    async getMediaById(mediaId) {
      workspaceCalls.push({ op: "media", mediaId });
      if (mediaId === "media-audio-1") {
        return {
          id: mediaId,
          url: "https://cdn.example.com/audio/theme.mp3",
          status: "success",
          mediaType: "audio",
        };
      }
      if (mediaId === "media-clip-1") {
        return {
          id: mediaId,
          url: "https://cdn.example.com/video/clip.mp4",
          status: "success",
          mediaType: "video",
        };
      }
      return {
        id: mediaId,
        url: `https://cdn.example.com/media/${mediaId}.png`,
        status: "success",
        mediaType: "image",
      };
    },
    async getAssetPrimaryMedia(assetId) {
      workspaceCalls.push({ op: "asset", assetId });
      return {
        id: `m-${assetId}`,
        url: `https://cdn.example.com/assets/${assetId}.png`,
        status: "success",
        mediaType: "image",
      };
    },
    async assertWorkspaceOwns(kind, id, userId) {
      workspaceCalls.push({ op: "assertOwns", kind, id, userId });
      return { ok: true, id };
    },
    async saveMedia() {
      workspaceCalls.push({ op: "saveMedia" });
      throw new Error("saveMedia must NOT be called by platform_generate_image");
    },
    ...workspaceOverrides,
  };

  const { engine } = createTestFlowEngine({ models, workspace });
  return { engine, modelCalls, llmCalls, workspaceCalls };
}

describe("Platform Workflow: platform_generate_image (100% Base Nodes)", () => {
  it("saves cleanly with both platform and user trust and exposes symmetric 5-field inputContract", async () => {
    const { engine } = createImageHarness();

    const userSaved = await engine.saveFlow({
      userId: "u-alice",
      trust: "user",
      name: "User Image Flow",
      flow: generateImageFlow,
    });
    assert.equal(userSaved.trust, "user");
    assert.equal(userSaved.userId, "u-alice");

    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_image",
      description: "Reusable Base-Node image generator",
      flow: generateImageFlow,
    });

    assert.equal(saved.trust, "platform");
    assert.equal(saved.userId, null);
    assert.equal(saved.inputContract.mode, "workflowInputs");
    assert.deepEqual(
      saved.inputContract.fields.map((f) => ({ name: f.name, type: f.type, required: f.required })),
      [
        { name: "model", type: "string", required: true },
        { name: "prompt", type: "string", required: false },
        { name: "config", type: "object", required: false },
        { name: "references", type: "object", required: false },
        { name: "slots", type: "object", required: false },
      ]
    );
  });

  it("handles text-to-image (z_image_turbo), multi-ref (nano_banana_2_1), base+ref edit (gemini_image_3_pro), single-image edit (ideogram_4), and promptless layers (seedream_5_5_layers) returning { url, status } only", async () => {
    const { engine, modelCalls, workspaceCalls } = createImageHarness();
    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_image",
      flow: generateImageFlow,
    });

    // 1. Text-to-image on z_image_turbo (0 Workspace calls)
    const t2i = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "z_image_turbo",
        prompt: "Minimalist ceramic vase on warm travertine stone",
        config: { aspect_ratio: "3:4", resolution: "1k", seed: 42 },
      },
    });
    assert.equal(t2i.status, "completed");
    assert.deepEqual(t2i.finalOutput.format_output, {
      url: "https://provider.cdn/image/z_image_turbo-out.png",
      status: "completed",
    });
    assert.equal(workspaceCalls.length, 0);
    assert.equal(modelCalls[0].modelId, "z_image_turbo");
    assert.equal(modelCalls[0].prompt, "Minimalist ceramic vase on warm travertine stone");
    assert.deepEqual(modelCalls[0].params, {
      aspect_ratio: "3:4",
      resolution: "1k",
      seed: 42,
    });

    // 2. Multi-reference character + element on nano_banana_2_1 (sends images without duplicating reference_images)
    const multiRef = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "nano_banana_2_1",
        prompt: "<character:char-1> standing next to <element:elem-1>",
        config: { aspect_ratio: "16:9", resolution: "2k" },
        references: { characterIds: ["char-1"], elementIds: ["elem-1"] },
      },
    });
    assert.equal(multiRef.status, "completed");
    assert.equal(modelCalls[1].modelId, "nano_banana_2_1");
    assert.match(modelCalls[1].prompt, /Aria/);
    assert.match(modelCalls[1].prompt, /Hoverbike/);
    assert.match(modelCalls[1].prompt, /\[Reference Guide\]/);
    assert.deepEqual(modelCalls[1].images, [
      "https://cdn.example.com/chars/aria.png",
      "https://cdn.example.com/elems/bike.png",
    ]);
    assert.equal("reference_images" in modelCalls[1].params, false, "must not duplicate reference_images when images is supported");

    // 3. Base image slot + character reference together on gemini_image_3_pro
    const editWithRef = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "gemini_image_3_pro",
        prompt: "Place <character:char-1> into this neon street scene",
        references: { characterIds: ["char-1"] },
        slots: { input_image: { assetId: "bg-street" } },
      },
    });
    assert.equal(editWithRef.status, "completed");
    assert.equal(modelCalls[2].params.input_image, "https://cdn.example.com/assets/bg-street.png");
    assert.deepEqual(modelCalls[2].images, ["https://cdn.example.com/chars/aria.png"]);

    // 4. Single-image slot on ideogram_4
    const singleImg = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "ideogram_4",
        prompt: "Poster typography overlay reading OPEN ART",
        config: { image_weight: 60 },
        slots: { input_image: { mediaId: "poster-base" } },
      },
    });
    assert.equal(singleImg.status, "completed");
    assert.equal(modelCalls[3].modelId, "ideogram_4");
    assert.equal(modelCalls[3].params.input_image, "https://cdn.example.com/media/poster-base.png");
    assert.equal(modelCalls[3].params.image_weight, 60);

    // 5. Promptless layer decomposition on seedream_5_5_layers
    const layers = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "seedream_5_5_layers",
        slots: { input_image: { assetId: "scene-flat" } },
      },
    });
    assert.equal(layers.status, "completed");
    assert.ok(!modelCalls[4].prompt, "promptless layer model should not receive a prompt");
    assert.equal(modelCalls[4].params.input_image, "https://cdn.example.com/assets/scene-flat.png");

    // Never touched saveMedia
    assert.equal(workspaceCalls.some((c) => c.op === "saveMedia"), false);
  });

  it("uses models.schema@1 dynamically to reject non-image models and unsupported capabilities (zero silent drops)", async () => {
    const { engine, modelCalls, workspaceCalls } = createImageHarness();
    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_image",
      flow: generateImageFlow,
    });

    // 1. Reject video model immediately before touching Workspace
    const wrongDomain = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "veo_3_1",
        prompt: "This is a video model, not image",
        references: { characterIds: ["char-1"] },
      },
    });
    assert.equal(wrongDomain.status, "failed");
    assert.equal(wrongDomain.errorSummary.code, "FLOW_MODEL_DOMAIN_MISMATCH");
    assert.equal(workspaceCalls.length, 0, "must fail before any Workspace DB lookup");

    // 2. Reject input_image on text-only model z_image_turbo
    const turboInputImg = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "z_image_turbo",
        prompt: "Restyle this",
        slots: { input_image: { assetId: "photo-1" } },
      },
    });
    assert.equal(turboInputImg.status, "failed");
    assert.equal(turboInputImg.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.match(turboInputImg.errorSummary.message, /z_image_turbo.*does not support input_image/i);

    // 3. Reject multi-image references on single-image model ideogram_4
    const ideoRefs = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "ideogram_4",
        prompt: "<character:char-1> portrait",
        references: { characterIds: ["char-1"] },
      },
    });
    assert.equal(ideoRefs.status, "failed");
    assert.equal(ideoRefs.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.match(ideoRefs.errorSummary.message, /ideogram_4.*does not support multi-image references/i);

    // 4. Reject video references on image models
    const vidRef = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "nano_banana_2_1",
        prompt: "Use this clip",
        references: { mediaIds: ["media-clip-1"] },
      },
    });
    assert.equal(vidRef.status, "failed");
    assert.equal(vidRef.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.match(vidRef.errorSummary.message, /do not support video references/i);

    // 5. Reject audio references on image models
    const audioRef = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "nano_banana_2_1",
        prompt: "Use this audio",
        references: { mediaIds: ["media-audio-1"] },
      },
    });
    assert.equal(audioRef.status, "failed");
    assert.equal(audioRef.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.match(audioRef.errorSummary.message, /do not support audio references/i);

    assert.equal(modelCalls.length, 0);
  });

  it("is callable directly as a single reusable node from a user flow via core.execute_flow, retries transient failures, and surfaces guard errors", async () => {
    let providerTries = 0;
    const { engine } = createImageHarness({
      runModelImpl: async (req) => {
        providerTries += 1;
        if (providerTries === 1) {
          const err = new Error("Transient 503");
          err.code = "PROVIDER_UNAVAILABLE";
          throw err;
        }
        return {
          images: [{ url: `https://provider.cdn/image/${req.modelId}-retried.png` }],
        };
      },
    });

    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_image",
      flow: generateImageFlow,
    });

    // 1. User flow calls platform_generate_image without needing allowSystemNodes: true
    const ok = await engine.runFlow({
      userId: "u-alice",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "make_img",
            type: "core.execute_flow",
            typeVersion: 1,
            params: {
              source: "database",
              workflowId: saved.flowId,
              mode: "once",
              workflowInputs: {
                model: "nano_banana_2_1",
                prompt: "{{ $trigger.idea }}",
                config: { aspect_ratio: "1:1" },
              },
            },
          },
        ],
        connections: {},
      },
      input: { idea: "Cyberpunk coffee shop in the rain" },
    });

    assert.equal(ok.status, "completed");
    assert.equal(providerTries, 2, "run_image node must retry once on transient provider failure");
    assert.deepEqual(ok.finalOutput.make_img, {
      url: "https://provider.cdn/image/nano_banana_2_1-retried.png",
      status: "completed",
    });

    // 2. Guard error surfaces cleanly to parent user flow
    const errRes = await engine.runFlow({
      userId: "u-alice",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "bad_img",
            type: "core.execute_flow",
            typeVersion: 1,
            params: {
              source: "database",
              workflowId: saved.flowId,
              mode: "once",
              workflowInputs: {
                model: "z_image_turbo",
                prompt: "Edit this",
                slots: { input_image: { assetId: "photo-1" } },
              },
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(errRes.status, "failed");
    assert.match(errRes.errorSummary.message, /z_image_turbo.*does not support input_image/i);
  });

  it("runs inline LLM JSON safety check as normal output (never failing check_safety on unsafe prompt), branches to core.stop_and_error before Workspace/provider, and skips LLM on promptless runs", async () => {
    let nextSafetyReply = null;
    let failSafetyTechnically = false;
    const { engine, modelCalls, llmCalls, workspaceCalls } = createImageHarness({
      safetyImpl: async (req) => {
        if (failSafetyTechnically) {
          const err = new Error("Upstream 503");
          err.code = "PROVIDER_UNAVAILABLE";
          throw err;
        }
        if (nextSafetyReply !== null) {
          const reply = nextSafetyReply;
          nextSafetyReply = null;
          return { text: reply, durationMs: 70 };
        }
        const isUnsafe = /unsafe/i.test(req.prompt || "");
        return {
          text: JSON.stringify(
            isUnsafe
              ? { safe: false, reason: "Prohibited image prompt content" }
              : { safe: true, reason: "" }
          ),
          durationMs: 70,
        };
      },
    });

    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_image",
      flow: generateImageFlow,
    });

    // 1. Unsafe prompt -> check_safety SUCCEEDS as normal JSON output, core.if routes Side 2 -> stop_unsafe_prompt
    const unsafe = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "nano_banana_2_1",
        prompt: "An unsafe forbidden portrait",
        references: { characterIds: ["char-1"] },
      },
    });
    assert.equal(unsafe.status, "failed");
    assert.equal(unsafe.nodeSummaries.check_safety.status, "completed");
    assert.equal("parse_safety" in unsafe.nodeSummaries, false);
    assert.equal("rejoin_after_safety" in unsafe.nodeSummaries, false);
    assert.equal("pack_config" in unsafe.nodeSummaries, false);
    assert.equal(unsafe.nodeSummaries.is_prompt_safe.status, "completed");
    assert.equal(unsafe.nodeSummaries.stop_unsafe_prompt.status, "failed");
    assert.equal(unsafe.nodeSummaries.resolve_refs.status, "skipped");
    assert.equal(unsafe.nodeSummaries.run_image.status, "skipped");
    assert.equal(unsafe.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.equal(unsafe.errorSummary.message, "Prohibited image prompt content");
    assert.equal(workspaceCalls.length, 0, "unsafe prompt must stop before Workspace DB lookups");
    assert.equal(modelCalls.length, 0, "unsafe prompt must never call image provider");

    // 2. Missing reason falls back to default message safely via core.execute_flow
    nextSafetyReply = "{\"safe\": false}";
    const subflowUnsafe = await engine.runFlow({
      userId: "u-alice",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "img",
            type: "core.execute_flow",
            typeVersion: 1,
            params: {
              source: "database",
              workflowId: saved.flowId,
              mode: "once",
              workflowInputs: { model: "z_image_turbo", prompt: "Blocked prompt" },
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(subflowUnsafe.status, "failed");
    assert.match(subflowUnsafe.errorSummary.message, /Prompt rejected by safety check/);
    assert.equal(modelCalls.length, 0);

    // 3. Promptless seedream_5_5_layers with explicit { config: {} } skips check_safety cleanly (0 LLM calls)
    const llmCountBeforePromptless = llmCalls.length;
    const promptless = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "seedream_5_5_layers",
        config: {},
        slots: { input_image: { assetId: "scene-flat" } },
      },
    });
    assert.equal(promptless.status, "completed");
    assert.equal(llmCalls.length, llmCountBeforePromptless, "promptless image run must skip safety LLM");
    assert.equal(promptless.nodeSummaries.check_safety.status, "skipped");

    // 4. config.prompt resolves <character:id> tags via prep_prompt & parses LLM preamble JSON cleanly
    nextSafetyReply = 'Sure! Here is my verdict: {"safe": true, "reason": ""}';
    const cfgPromptRun = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "nano_banana_2_1",
        config: { prompt: "<character:char-1> in neon Tokyo" },
        references: { characterIds: ["char-1"] },
      },
    });
    assert.equal(cfgPromptRun.status, "completed");
    assert.match(modelCalls[modelCalls.length - 1].prompt, /@Aria/);
    assert.match(modelCalls[modelCalls.length - 1].prompt, /\[Reference Guide\]/);

    // 5. Transient LLM error retries once (maxTries: 2), permanent LLM error does 0 retries
    const llmCountBeforeTechFail = llmCalls.length;
    failSafetyTechnically = true;
    const techFail = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: { model: "z_image_turbo", prompt: "Calm ocean" },
    });
    assert.equal(techFail.status, "failed");
    assert.equal(techFail.nodeSummaries.check_safety.status, "failed");
    assert.equal(llmCalls.length, llmCountBeforeTechFail + 2, "check_safety must retry once on transient error");

    const permHarness = createImageHarness({
      safetyImpl: async () => {
        const err = new Error("Bad API key");
        err.code = "AUTH_REQUIRED";
        throw err;
      },
    });
    const permSaved = await permHarness.engine.saveFlow({ trust: "platform", name: "p_img_perm", flow: generateImageFlow });
    const permFail = await permHarness.engine.runFlow({
      userId: "u-alice",
      flowId: permSaved.flowId,
      input: { model: "z_image_turbo", prompt: "Calm ocean" },
    });
    assert.equal(permFail.status, "failed");
    assert.equal(permHarness.llmCalls.length, 1, "check_safety must NOT retry permanent error");
  });

  it("blocks content-safety bypasses via whitespace prompt + config.prompt and unresolved tag-only prompt + config.prompt", async () => {
    const { engine, modelCalls, llmCalls } = createImageHarness({
      safetyImpl: async (req) => ({
        text: JSON.stringify(
          /unsafe/i.test(req.prompt || "")
            ? { safe: false, reason: "Blocked unsafe prompt" }
            : { safe: true, reason: "" }
        ),
        durationMs: 20,
      }),
    });
    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_image_safety_bypass",
      flow: generateImageFlow,
    });

    // 1. Whitespace-only prompt + unsafe config.prompt MUST run check_safety and fail
    const wsUnsafe = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: { model: "nano_banana_2_1", prompt: "   ", config: { prompt: "An UNSAFE image prompt" } },
    });
    assert.equal(wsUnsafe.status, "failed");
    assert.equal(wsUnsafe.nodeSummaries.check_safety.status, "completed");
    assert.equal(wsUnsafe.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.equal(modelCalls.length, 0);

    // 2. Whitespace-only prompt + safe config.prompt flows through check_safety -> prep_prompt -> models.run
    const wsSafe = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "z_image_turbo",
        prompt: "   ",
        config: { prompt: "Serene pine forest at dawn", aspect_ratio: "16:9" },
      },
    });
    assert.equal(wsSafe.status, "completed");
    assert.equal(modelCalls[0].prompt, "Serene pine forest at dawn");
    assert.equal(modelCalls[0].params.aspect_ratio, "16:9");

    // 3. Unresolved tag-only prompt + unsafe config.prompt must NOT leak raw config.prompt to models.run
    const callsBeforeTag = modelCalls.length;
    const tagRequired = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "nano_banana_2_1",
        prompt: "<character:nonexistent>",
        config: { prompt: "An UNSAFE leaked prompt" },
      },
    });
    assert.equal(tagRequired.status, "failed");
    assert.equal(tagRequired.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
    assert.equal(modelCalls.length, callsBeforeTag, "raw config.prompt must never reach required-prompt model");

    // 4. Same tag-only vector on promptless model must omit prompt completely (never leak config.prompt)
    const tagPromptless = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "seedream_5_5_layers",
        prompt: "<character:nonexistent>",
        config: { prompt: "An UNSAFE leaked prompt" },
        slots: { input_image: { assetId: "scene-flat" } },
      },
    });
    assert.equal(tagPromptless.status, "completed");
    assert.equal(modelCalls[modelCalls.length - 1].prompt, undefined);
    assert.ok(llmCalls.length >= 4);
  });
});
