/**
 * End-to-End Public-Seam Verification of `scripts/flows/generate-video.flow.json`
 * (`platform_generate_video` — composed 100% from built-in Base Nodes).
 *
 * Strictly Rule R20 compliant: imports ONLY `#flow-engine/tools`, `#models/tools`,
 * `node:*`, `tests/helpers/*`, and the pure JSON flow blueprint.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getCatalog, getModelSchema, validateModelInputs } from "#models/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";
import generateVideoFlow from "../../../scripts/flows/generate-video.flow.json" with { type: "json" };

function createVideoHarness({ runModelImpl, safetyImpl, workspaceOverrides = {} } = {}) {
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
        videos: [{ url: `https://provider.cdn/video/${req.modelId}-out.mp4` }],
        durationMs: 1200,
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
      if (mediaId === "media-driver-vid") {
        return {
          id: mediaId,
          url: "https://cdn.example.com/video/driver.mp4",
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
      throw new Error("saveMedia must NOT be called by platform_generate_video");
    },
    ...workspaceOverrides,
  };

  const { engine } = createTestFlowEngine({ models, workspace });
  return { engine, modelCalls, llmCalls, workspaceCalls };
}

describe("Platform Workflow: platform_generate_video (100% Base Nodes)", () => {
  it("saves cleanly with both platform and user trust and exposes 5-field inputContract", async () => {
    const { engine } = createVideoHarness();

    const userSaved = await engine.saveFlow({
      userId: "u-alice",
      trust: "user",
      name: "User Video Flow",
      flow: generateVideoFlow,
    });
    assert.equal(userSaved.trust, "user");
    assert.equal(userSaved.userId, "u-alice");

    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_video",
      description: "Reusable Base-Node video generator",
      flow: generateVideoFlow,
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

  it("handles text-to-video (veo_3_1), keyframe slots (kling_3_0_pro), multi-ref (seedance_2 & wan_3_0), and promptless motion transfer (genjutsu_motion_transfer) returning { url, status } only", async () => {
    const { engine, modelCalls, workspaceCalls } = createVideoHarness();
    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_video",
      flow: generateVideoFlow,
    });

    // 1. Plain text-to-video on veo_3_1 (0 workspace calls, no empty media arrays)
    const t2v = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "veo_3_1",
        prompt: "A golden retriever running on a sunlit beach",
        config: { duration: 6, aspect_ratio: "16:9", resolution: "720p", generate_audio: true },
      },
    });
    assert.equal(t2v.status, "completed");
    assert.deepEqual(t2v.finalOutput.format_output, {
      url: "https://provider.cdn/video/veo_3_1-out.mp4",
      status: "completed",
    });
    assert.equal(workspaceCalls.length, 0);
    assert.equal(modelCalls[0].modelId, "veo_3_1");
    assert.equal(modelCalls[0].prompt, "A golden retriever running on a sunlit beach");
    assert.deepEqual(modelCalls[0].params, {
      duration: 6,
      aspect_ratio: "16:9",
      resolution: "720p",
      generate_audio: true,
    });

    // 2. Keyframe start + end frame slots via Workspace on kling_3_0_pro
    const kf = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "kling_3_0_pro",
        prompt: "Smooth dolly zoom across futuristic skyline",
        config: { duration: 5, resolution: "1080p", cfg_scale: 0.7 },
        slots: {
          input_image: { assetId: "start-frame" },
          last_frame: { mediaId: "end-frame" },
        },
      },
    });
    assert.equal(kf.status, "completed");
    assert.deepEqual(kf.finalOutput.format_output, {
      url: "https://provider.cdn/video/kling_3_0_pro-out.mp4",
      status: "completed",
    });
    assert.equal(modelCalls[1].modelId, "kling_3_0_pro");
    assert.equal(modelCalls[1].prompt, "Smooth dolly zoom across futuristic skyline");
    assert.equal(modelCalls[1].params.input_image, "https://cdn.example.com/assets/start-frame.png");
    assert.equal(modelCalls[1].params.last_frame, "https://cdn.example.com/media/end-frame.png");
    assert.equal(modelCalls[1].params.cfg_scale, 0.7);

    // 3. Multi-reference character + element on seedance_2 (keeps reference_images, strips images)
    const multiSeedance = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "seedance_2",
        prompt: "<character:char-1> riding <element:elem-1> at night",
        config: { duration: 5, resolution: "720p", generate_audio: true },
        references: { characterIds: ["char-1"], elementIds: ["elem-1"] },
      },
    });
    assert.equal(multiSeedance.status, "completed");
    assert.match(modelCalls[2].prompt, /Aria/);
    assert.match(modelCalls[2].prompt, /Hoverbike/);
    assert.match(modelCalls[2].prompt, /\[Reference Guide\]/);
    assert.deepEqual(modelCalls[2].params.reference_images, [
      "https://cdn.example.com/chars/aria.png",
      "https://cdn.example.com/elems/bike.png",
    ]);
    assert.equal("images" in modelCalls[2].params, false, "seedance_2 must strip unsupported images key");
    assert.equal(modelCalls[2].images, undefined, "seedance_2 must not receive top-level images");

    // 4. Multi-reference images + videos + audio on wan_3_0 (keeps images, reference_videos, audio_urls; strips reference_images, audio_url)
    const multiWan = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "wan_3_0",
        prompt: "<character:char-1> walking with epic music",
        config: { duration: 5, aspect_ratio: "16:9", resolution: "720p" },
        references: {
          characterIds: ["char-1"],
          mediaIds: ["media-audio-1", "media-driver-vid"],
        },
      },
    });
    assert.equal(multiWan.status, "completed");
    assert.match(modelCalls[3].prompt, /Aria/);
    assert.deepEqual(modelCalls[3].images, ["https://cdn.example.com/chars/aria.png"]);
    assert.deepEqual(modelCalls[3].params.reference_videos, ["https://cdn.example.com/video/driver.mp4"]);
    assert.deepEqual(modelCalls[3].params.audio_urls, ["https://cdn.example.com/audio/theme.mp3"]);
    assert.equal("reference_images" in modelCalls[3].params, false);
    assert.equal("audio_url" in modelCalls[3].params, false);

    // 5. Promptless motion transfer on genjutsu_motion_transfer via slots (input_video) + references.assetIds (images)
    const motion = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "genjutsu_motion_transfer",
        config: { resolution: "720p" },
        references: { assetIds: ["subject-img"] },
        slots: {
          input_video: { mediaId: "media-driver-vid" },
        },
      },
    });
    assert.equal(motion.status, "completed");
    assert.ok(!motion.errorSummary);
    assert.ok(!modelCalls[4].prompt, "promptless motion transfer should not receive a prompt");
    assert.deepEqual(modelCalls[4].images, ["https://cdn.example.com/assets/subject-img.png"]);
    assert.deepEqual(modelCalls[4].params, {
      input_video: "https://cdn.example.com/video/driver.mp4",
      resolution: "720p",
    });

    // Never touched saveMedia
    assert.equal(workspaceCalls.some((c) => c.op === "saveMedia"), false);
  });

  it("enforces frame/reference guard conditions (last_frame requires input_image, rejects keyframe + visual references conflicts) while allowing runway_act_two and audio+keyframes on wan_2_7", async () => {
    const { engine, modelCalls } = createVideoHarness();
    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_video",
      flow: generateVideoFlow,
    });

    // 1. Reject last_frame without input_image (both via slots and via raw config)
    const missingStart = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "kling_3_0_pro",
        prompt: "End on sunset",
        slots: { last_frame: { mediaId: "end-only" } },
      },
    });
    assert.equal(missingStart.status, "failed");
    assert.equal(missingStart.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.match(missingStart.errorSummary.message, /requires input_image/i);
    assert.equal(modelCalls.length, 0);

    // 2. Reject mixing keyframe slots (input_image + last_frame) with visual references (characters/elements/images)
    const conflictBoth = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "seedance_2",
        prompt: "<character:char-1> walking between frames",
        references: { characterIds: ["char-1"] },
        slots: {
          input_image: { assetId: "start-frame" },
          last_frame: { mediaId: "end-frame" },
        },
      },
    });
    assert.equal(conflictBoth.status, "failed");
    assert.equal(conflictBoth.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.match(conflictBoth.errorSummary.message, /Cannot combine start\/end frame mode/i);
    assert.equal(modelCalls.length, 0);

    // 3. Reject mixing start frame (input_image) with reference videos on a parent core.execute_flow call (caller-facing message!)
    const conflictViaSubflow = await engine.runFlow({
      userId: "u-alice",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "call_vid",
            type: "core.execute_flow",
            typeVersion: 1,
            params: {
              source: "database",
              workflowId: saved.flowId,
              mode: "once",
              workflowInputs: {
                model: "wan_3_0",
                prompt: "Mix frames and refs",
                references: { mediaIds: ["media-driver-vid"] },
                slots: { input_image: { assetId: "start-frame" } },
              },
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(conflictViaSubflow.status, "failed");
    assert.match(conflictViaSubflow.errorSummary.message, /Cannot combine start\/end frame mode/i);
    assert.equal(modelCalls.length, 0);

    // 4. ALLOW wan_2_7 keyframes (input_image + last_frame) + audio reference (not a visual ref conflict)
    const wanWithAudio = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "wan_2_7",
        prompt: "Camera sweeps smoothly to the final frame",
        references: { mediaIds: ["media-audio-1"] },
        slots: {
          input_image: { assetId: "start-frame" },
          last_frame: { mediaId: "end-frame" },
        },
      },
    });
    assert.equal(wanWithAudio.status, "completed");
    assert.equal(modelCalls[0].modelId, "wan_2_7");
    assert.equal(modelCalls[0].params.input_image, "https://cdn.example.com/assets/start-frame.png");
    assert.equal(modelCalls[0].params.last_frame, "https://cdn.example.com/media/end-frame.png");
    assert.equal(modelCalls[0].params.audio_url, "https://cdn.example.com/audio/theme.mp3");

    // 5. ALLOW runway_act_two with singular reference_video via slots + input_image portrait
    const actTwo = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "runway_act_two",
        slots: {
          input_image: { assetId: "portrait-char" },
          reference_video: { mediaId: "media-driver-vid" },
        },
      },
    });
    assert.equal(actTwo.status, "completed");
    assert.equal(modelCalls[1].modelId, "runway_act_two");
    assert.equal(modelCalls[1].params.input_image, "https://cdn.example.com/assets/portrait-char.png");
    assert.equal(modelCalls[1].params.reference_video, "https://cdn.example.com/video/driver.mp4");

    // 6. ALLOW runway_act_two with input_video slot + driving reference_video via references.mediaIds
    const actTwoViaRefs = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "runway_act_two",
        references: { mediaIds: ["media-driver-vid"] },
        slots: {
          input_video: { mediaId: "media-driver-vid" },
        },
      },
    });
    assert.equal(actTwoViaRefs.status, "completed");
    assert.equal(modelCalls[2].params.input_video, "https://cdn.example.com/video/driver.mp4");
    assert.equal(modelCalls[2].params.reference_video, "https://cdn.example.com/video/driver.mp4");
  });

  it("uses models.schema@1 dynamically to reject non-video models and unsupported capabilities (zero silent drops)", async () => {
    const { engine, modelCalls, workspaceCalls } = createVideoHarness();
    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_video",
      flow: generateVideoFlow,
    });

    // 1. Reject non-video model immediately before touching Workspace
    const wrongDomain = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "z_image_turbo",
        prompt: "This is an image model, not video",
        references: { characterIds: ["char-1"] },
      },
    });
    assert.equal(wrongDomain.status, "failed");
    assert.equal(wrongDomain.errorSummary.code, "FLOW_MODEL_DOMAIN_MISMATCH");
    assert.equal(workspaceCalls.length, 0, "must fail before any Workspace DB lookup");
    assert.equal(modelCalls.length, 0);

    // 2. Reject multi-image references on veo_3_1 (supports input_image/last_frame only — no silent drop!)
    const veoRefs = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "veo_3_1",
        prompt: "<character:char-1> walking on mars",
        references: { characterIds: ["char-1"] },
      },
    });
    assert.equal(veoRefs.status, "failed");
    assert.equal(veoRefs.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.match(veoRefs.errorSummary.message, /veo_3_1.*does not support multi-image references/i);
    assert.equal(modelCalls.length, 0);

    // 3. Reject last_frame on hailuo_2_3 (does not support last_frame — no silent drop!)
    const hailuoLastFrame = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "hailuo_2_3",
        prompt: "Smooth transition",
        slots: {
          input_image: { assetId: "start-frame" },
          last_frame: { mediaId: "end-frame" },
        },
      },
    });
    assert.equal(hailuoLastFrame.status, "failed");
    assert.equal(hailuoLastFrame.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.match(hailuoLastFrame.errorSummary.message, /hailuo_2_3.*does not support last_frame/i);
    assert.equal(modelCalls.length, 0);

    // 4. Reject reference audio on veo_3_1 (no audio_url / audio_urls support)
    const veoAudio = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "veo_3_1",
        prompt: "Dance to beat",
        references: { mediaIds: ["media-audio-1"] },
      },
    });
    assert.equal(veoAudio.status, "failed");
    assert.equal(veoAudio.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.match(veoAudio.errorSummary.message, /veo_3_1.*does not support reference audio/i);

    // 5. Reject input_video on veo_3_1 (no input_video support)
    const veoInputVideo = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "veo_3_1",
        prompt: "Edit clip",
        slots: { input_video: { mediaId: "media-driver-vid" } },
      },
    });
    assert.equal(veoInputVideo.status, "failed");
    assert.equal(veoInputVideo.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.match(veoInputVideo.errorSummary.message, /veo_3_1.*does not support input_video/i);

    // 6. Surface exact actionable capability error when called from a user flow via core.execute_flow
    const subflowCapabilityErr = await engine.runFlow({
      userId: "u-alice",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "vid",
            type: "core.execute_flow",
            typeVersion: 1,
            params: {
              source: "database",
              workflowId: saved.flowId,
              mode: "once",
              workflowInputs: {
                model: "kling_3_0_pro",
                prompt: "<character:char-1> running",
                references: { characterIds: ["char-1"] },
              },
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(subflowCapabilityErr.status, "failed");
    assert.match(
      subflowCapabilityErr.errorSummary.message,
      /kling_3_0_pro.*does not support multi-image references/i
    );
    assert.equal(modelCalls.length, 0);
  });

  it("is callable directly as a single reusable node from a user flow via core.execute_flow and retries transient provider failures", async () => {
    let providerTries = 0;
    const { engine } = createVideoHarness({
      runModelImpl: async (req) => {
        providerTries += 1;
        if (providerTries === 1) {
          const err = new Error("Transient 503");
          err.code = "PROVIDER_UNAVAILABLE";
          throw err;
        }
        return {
          videos: [{ url: `https://provider.cdn/video/${req.modelId}-retried.mp4` }],
        };
      },
    });

    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_video",
      flow: generateVideoFlow,
    });

    // User flow calls platform_generate_video via core.execute_flow without needing allowSystemNodes: true!
    const userCaller = {
      schemaVersion: 1,
      nodes: [
        {
          id: "make_vid",
          type: "core.execute_flow",
          typeVersion: 1,
          params: {
            source: "database",
            workflowId: saved.flowId,
            mode: "once",
            workflowInputs: {
              model: "veo_3_1",
              prompt: "{{ $trigger.scene }}",
              config: { duration: 6, aspect_ratio: "16:9" },
            },
          },
        },
      ],
      connections: {},
    };

    const ok = await engine.runFlow({
      userId: "u-alice",
      flow: userCaller,
      input: { scene: "Cinematic sunrise over desert dunes" },
    });

    assert.equal(ok.status, "completed");
    assert.equal(providerTries, 2, "run_video node must retry once on transient provider failure");
    assert.deepEqual(ok.finalOutput.make_vid, {
      url: "https://provider.cdn/video/veo_3_1-retried.mp4",
      status: "completed",
    });

    // Missing required model input fails immediately at subflow_trigger with clear field error
    const missingModel = await engine.runFlow({
      userId: "u-alice",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "bad_call",
            type: "core.execute_flow",
            typeVersion: 1,
            params: {
              source: "database",
              workflowId: saved.flowId,
              mode: "once",
              workflowInputs: { prompt: "no model passed" },
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(missingModel.status, "failed");
    assert.match(missingModel.errorSummary.message, /"model" is required/);
  });

  it("runs inline LLM JSON safety check as normal output (never failing check_safety on unsafe prompt), branches to core.stop_and_error before Workspace/provider, and skips LLM on promptless runs", async () => {
    let nextSafetyReply = null;
    let failSafetyTechnically = false;
    const { engine, modelCalls, llmCalls, workspaceCalls } = createVideoHarness({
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
              ? { safe: false, reason: "Prohibited violent video prompt" }
              : { safe: true, reason: "" }
          ),
          durationMs: 70,
        };
      },
    });

    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_video",
      flow: generateVideoFlow,
    });

    // 1. Unsafe prompt -> check_safety SUCCEEDS as normal JSON output, core.if routes Side 2 -> stop_unsafe_prompt
    const unsafe = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "veo_3_1",
        prompt: "An unsafe violent scene",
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
    assert.equal(unsafe.nodeSummaries.run_video.status, "skipped");
    assert.equal(unsafe.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
    assert.equal(unsafe.errorSummary.message, "Prohibited violent video prompt");
    assert.equal(workspaceCalls.length, 0, "unsafe prompt must stop before Workspace DB lookups");
    assert.equal(modelCalls.length, 0, "unsafe prompt must never call video provider");

    // 2. Preamble + markdown-fenced JSON from LLM parses cleanly and surfaces via core.execute_flow
    nextSafetyReply = "Verdict:\n```json\n{\"safe\": false, \"reason\": \"Fenced video safety rejection\"}\n```";
    const subflowUnsafe = await engine.runFlow({
      userId: "u-alice",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "vid",
            type: "core.execute_flow",
            typeVersion: 1,
            params: {
              source: "database",
              workflowId: saved.flowId,
              mode: "once",
              workflowInputs: { model: "veo_3_1", prompt: "Borderline prompt" },
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(subflowUnsafe.status, "failed");
    assert.match(subflowUnsafe.errorSummary.message, /Fenced video safety rejection/);
    assert.equal(modelCalls.length, 0);

    // 3. Promptless motion transfer with explicit { config: {} } skips check_safety cleanly (0 LLM calls)
    const llmCountBeforePromptless = llmCalls.length;
    const promptless = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "genjutsu_motion_transfer",
        config: {},
        references: { assetIds: ["subject-img"] },
        slots: { input_video: { mediaId: "media-driver-vid" } },
      },
    });
    assert.equal(promptless.status, "completed");
    assert.equal(llmCalls.length, llmCountBeforePromptless, "promptless video run must skip safety LLM");
    assert.equal(promptless.nodeSummaries.check_safety.status, "skipped");

    // 4. config.prompt resolves <character:id> tags & LLM preamble JSON parses cleanly
    nextSafetyReply = 'Sure! {"safe": true, "reason": ""}';
    const cfgPromptRun = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "seedance_2",
        config: { prompt: "<character:char-1> driving fast" },
        references: { characterIds: ["char-1"] },
      },
    });
    assert.equal(cfgPromptRun.status, "completed");
    assert.match(modelCalls[modelCalls.length - 1].prompt, /@Aria/);
    assert.match(modelCalls[modelCalls.length - 1].prompt, /\[Reference Guide\]/);

    // 5. input_audio is forwarded to models declaring input_audio parameter
    const audioModelCalls = [];
    const customModels = {
      getCatalog,
      validateModelInputs: () => {},
      getModelSchema(id) {
        if (id === "mock_audio_video") {
          return {
            id: "mock_audio_video",
            displayName: "Mock Audio Video",
            domain: "video",
            status: "active",
            parameters: { prompt: { type: "string" }, input_audio: { type: "string" } },
          };
        }
        return getModelSchema(id);
      },
      async runModel(req) {
        if (req.modelId === "gemini_3_1_flash_lite") return { text: '{"safe": true, "reason": ""}' };
        audioModelCalls.push(req);
        return { videos: [{ url: "https://provider.cdn/video/mock-audio-out.mp4" }] };
      },
    };
    const audioEngine = createTestFlowEngine({
      models: customModels,
      workspace: {
        assertWorkspaceOwns: async (_k, id) => ({ ok: true, id }),
        getMediaById: async (id) => ({ id, url: "https://cdn.example.com/audio/beat.mp3", status: "success", mediaType: "audio" }),
      },
    }).engine;
    const audioRun = await audioEngine.runFlow({
      userId: "u-alice",
      flow: generateVideoFlow,
      input: { model: "mock_audio_video", prompt: "Sync to music", references: { mediaIds: ["media-audio-1"] } },
    });
    assert.equal(audioRun.status, "completed");
    assert.equal(audioModelCalls[0].params.input_audio, "https://cdn.example.com/audio/beat.mp3");

    // 6. Transient LLM error retries once (maxTries: 2), permanent LLM error does 0 retries
    const llmCountBeforeTechFail = llmCalls.length;
    failSafetyTechnically = true;
    const techFail = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: { model: "veo_3_1", prompt: "Sunny beach" },
    });
    assert.equal(techFail.status, "failed");
    assert.equal(techFail.nodeSummaries.check_safety.status, "failed");
    assert.equal(llmCalls.length, llmCountBeforeTechFail + 2, "check_safety must retry once on transient error");

    const permHarness = createVideoHarness({
      safetyImpl: async () => {
        const err = new Error("Bad API key");
        err.code = "AUTH_REQUIRED";
        throw err;
      },
    });
    const permSaved = await permHarness.engine.saveFlow({ trust: "platform", name: "p_vid_perm", flow: generateVideoFlow });
    const permFail = await permHarness.engine.runFlow({
      userId: "u-alice",
      flowId: permSaved.flowId,
      input: { model: "veo_3_1", prompt: "Sunny beach" },
    });
    assert.equal(permFail.status, "failed");
    assert.equal(permHarness.llmCalls.length, 1, "check_safety must NOT retry permanent error");
  });

  it("blocks content-safety bypasses via whitespace prompt + config.prompt and unresolved tag-only prompt + config.prompt", async () => {
    const { engine, modelCalls, llmCalls } = createVideoHarness({
      safetyImpl: async (req) => ({
        text: JSON.stringify(
          /unsafe/i.test(req.prompt || "")
            ? { safe: false, reason: "Blocked unsafe video prompt" }
            : { safe: true, reason: "" }
        ),
        durationMs: 20,
      }),
    });
    const saved = await engine.saveFlow({
      trust: "platform",
      name: "platform_generate_video_safety_bypass",
      flow: generateVideoFlow,
    });

    // 1. Whitespace-only prompt + unsafe config.prompt MUST run check_safety and fail
    const wsUnsafe = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: { model: "veo_3_1", prompt: "   ", config: { prompt: "An UNSAFE video prompt" } },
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
        model: "veo_3_1",
        prompt: "   ",
        config: { prompt: "Ocean waves rolling at sunset", duration: 6 },
      },
    });
    assert.equal(wsSafe.status, "completed");
    assert.equal(modelCalls[0].prompt, "Ocean waves rolling at sunset");
    assert.equal(modelCalls[0].params.duration, 6);

    // 3. Unresolved tag-only prompt + unsafe config.prompt must NOT leak raw config.prompt to models.run
    const callsBeforeTag = modelCalls.length;
    const tagRequired = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "veo_3_1",
        prompt: "<character:nonexistent>",
        config: { prompt: "An UNSAFE leaked video prompt" },
      },
    });
    assert.equal(tagRequired.status, "failed");
    assert.equal(tagRequired.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
    assert.equal(modelCalls.length, callsBeforeTag, "raw config.prompt must never reach required-prompt video model");

    // 4. Same tag-only vector on promptless model omits prompt cleanly (never leaks config.prompt)
    const tagPromptless = await engine.runFlow({
      userId: "u-alice",
      flowId: saved.flowId,
      input: {
        model: "runway_act_two",
        prompt: "<character:nonexistent>",
        config: { prompt: "An UNSAFE leaked video prompt" },
        slots: {
          input_image: { assetId: "portrait-char" },
          reference_video: { mediaId: "media-driver-vid" },
        },
      },
    });
    assert.equal(tagPromptless.status, "completed");
    assert.equal(modelCalls[modelCalls.length - 1].prompt, undefined);
    assert.ok(llmCalls.length >= 4);
  });
});
