/**
 * Public-seam tests for `media.upscale@1` (Unified Image + Video Upscale Public Base Node).
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `#models/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getCatalog, getModelSchema, runModel, validateModelInputs } from "#models/tools";
import { createTestFlowEngine, createFakeWorkspacePort } from "../../helpers/flowEngineFakes.js";

function makeUpscaleFlow(params, nodeId = "n_upscale") {
  return {
    schemaVersion: 1,
    nodes: [
      {
        id: nodeId,
        type: "media.upscale",
        typeVersion: 1,
        params,
      },
    ],
    connections: {},
  };
}

describe("System 7: Flow Engine — media.upscale@1 Unified Public Base Node", () => {
  describe("1. Node Catalog (listNodeTypes) contract", () => {
    it("exposes media.upscale as a public base node with 3 params (model, media, config) and dynamically hydrates image + video upscale models only", async () => {
      const { engine } = createTestFlowEngine({
        models: { getCatalog, getModelSchema, validateModelInputs, runModel },
      });

      const nodes = await engine.listNodeTypes();
      const upscaleNode = nodes.find((n) => n.name === "media.upscale");
      assert.ok(upscaleNode, "media.upscale must be registered in public node catalog");
      assert.equal(upscaleNode.version, 1);
      assert.equal(upscaleNode.visibility, "public");
      assert.equal(upscaleNode.layer, "base");
      assert.equal(upscaleNode.category, "media");
      assert.deepEqual(
        upscaleNode.properties.map((p) => p.key),
        ["model", "media", "config"]
      );

      const modelProp = upscaleNode.properties[0];
      assert.equal(modelProp.type, "model_select");
      assert.deepEqual(modelProp.modelTasks, ["image_upscale", "video_upscale"]);
      assert.equal(modelProp.required, true);
      assert.ok(Array.isArray(modelProp.options) && modelProp.options.length >= 9);

      const optionIds = new Set(modelProp.options.map((o) => o.value));
      // Image upscalers
      assert.equal(optionIds.has("magnific_precision_upscaler_v2"), true);
      assert.equal(optionIds.has("topaz_upscale_image_creative"), true);
      assert.equal(optionIds.has("topaz_upscale_image_generative"), true);
      assert.equal(optionIds.has("topaz_upscale_image_precision"), true);
      // Video upscalers
      assert.equal(optionIds.has("magnific_video_upscaler_creative"), true);
      assert.equal(optionIds.has("runway_enhance_frame_rate"), true);
      assert.equal(optionIds.has("topaz_upscale_video_creative"), true);
      assert.equal(optionIds.has("topaz_upscale_video_generative"), true);
      assert.equal(optionIds.has("topaz_upscale_video_precision"), true);

      // Must NOT leak non-upscale models (image gen, video gen, LLM, remove_background)
      assert.equal(optionIds.has("z_image_turbo"), false);
      assert.equal(optionIds.has("seedream_5_5"), false);
      assert.equal(optionIds.has("kling_3_0_pro"), false);
      assert.equal(optionIds.has("gemini_3_1_flash_lite"), false);

      assert.equal(upscaleNode.properties[1].type, "url");
      assert.equal(upscaleNode.properties[1].required, true);
      assert.equal(upscaleNode.properties[2].type, "json");
      assert.equal(upscaleNode.properties[2].required, false);
    });
  });

  describe("2. Image & Video Upscaling, auto routing (input_image vs input_video), and config filtering", () => {
    it("routes image upscale models to input_image, strips foreign/reserved config keys, and returns { url, status } only", async () => {
      const receivedCalls = [];
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel(req) {
            receivedCalls.push(req);
            return {
              images: [{ url: "https://provider.cdn/out/upscaled-4x.png", mimeType: "image/png" }],
              model: req.modelId,
              durationMs: 410,
            };
          },
        },
      });

      const res = await engine.runFlow({
        userId: "u-img-up",
        input: { sourceUrl: "https://provider.cdn/in/raw.png" },
        flow: makeUpscaleFlow({
          model: "magnific_precision_upscaler_v2",
          media: "{{ $trigger.sourceUrl }}",
          config: {
            scale_factor: 4,
            flavor: "sublime",
            sharpen: 35,
            ultra_detail: 40,
            // Foreign keys from video/topaz models + reserved bypass keys -> MUST be stripped!
            target_fps: 60,
            enhancement_model: "Proteus",
            h264_output: true,
            prompt: "strip-me-on-precision",
            input_image: "file:///etc/passwd",
            input_video: "http://127.0.0.1/secret.mp4",
            model: "topaz_upscale_image_creative",
            media: "http://127.0.0.1/bypass.png",
            output_count: 8,
            batch_size: 4,
            unknown_extra: "drop-me",
          },
        }),
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput, {
        n_upscale: { url: "https://provider.cdn/out/upscaled-4x.png", status: "completed" },
      });
      assert.deepEqual(Object.keys(res.finalOutput.n_upscale).sort(), ["status", "url"]);

      assert.equal(receivedCalls.length, 1);
      assert.equal(receivedCalls[0].modelId, "magnific_precision_upscaler_v2");
      assert.deepEqual(receivedCalls[0].params, {
        input_image: "https://provider.cdn/in/raw.png",
        scale_factor: 4,
        flavor: "sublime",
        sharpen: 35,
        ultra_detail: 40,
      });
    });

    it("routes video upscale models to input_video, filters foreign image keys, and extracts URL from videos output", async () => {
      const receivedCalls = [];
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel(req) {
            receivedCalls.push(req);
            return {
              data: {
                videos: [{ url: "https://provider.cdn/out/upscaled-4k.mp4" }],
              },
              model: req.modelId,
              durationMs: 2200,
            };
          },
        },
      });

      const res = await engine.runFlow({
        userId: "u-vid-up",
        flow: makeUpscaleFlow({
          model: "topaz_upscale_video_precision",
          media: "https://provider.cdn/in/clip.mp4",
          config: {
            scale_factor: 2,
            enhancement_model: "Proteus",
            target_fps: 60,
            h264_output: true,
            noise: 0.2,
            // Image-only & reserved keys -> MUST be stripped!
            flavor: "sublime",
            face_enhancement: true,
            input_image: "https://evil.example/hijack.png",
            input_video: "http://127.0.0.1/hijack.mp4",
          },
        }),
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput, {
        n_upscale: { url: "https://provider.cdn/out/upscaled-4k.mp4", status: "completed" },
      });

      assert.equal(receivedCalls.length, 1);
      assert.equal(receivedCalls[0].modelId, "topaz_upscale_video_precision");
      assert.deepEqual(receivedCalls[0].params, {
        input_video: "https://provider.cdn/in/clip.mp4",
        scale_factor: 2,
        enhancement_model: "Proteus",
        target_fps: 60,
        h264_output: true,
        noise: 0.2,
      });
    });

    it("allows optional prompt inside config ONLY for upscale models that declare it, and rejects oversized prompts", async () => {
      const receivedCalls = [];
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel(req) {
            receivedCalls.push(req);
            return { url: "https://provider.cdn/out/gen-up.png", durationMs: 120 };
          },
        },
      });

      const okRes = await engine.runFlow({
        userId: "u-gen-up",
        flow: makeUpscaleFlow({
          model: "topaz_upscale_image_generative",
          media: "https://provider.cdn/in/portrait.png",
          config: {
            scale_factor: 2,
            prompt: "crisp skin texture, natural daylight",
          },
        }),
      });
      assert.equal(okRes.status, "completed");
      assert.equal(receivedCalls[0].params.prompt, "crisp skin texture, natural daylight");

      const oversized = await engine.runFlow({
        userId: "u-gen-up",
        flow: makeUpscaleFlow({
          model: "topaz_upscale_image_generative",
          media: "https://provider.cdn/in/portrait.png",
          config: {
            prompt: "a".repeat(20_000),
          },
        }),
      });
      assert.equal(oversized.status, "failed");
      assert.equal(oversized.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
      assert.equal(receivedCalls.length, 1);
    });
  });

  describe("3. Security: model eligibility, SSRF protection, and input validation", () => {
    it("rejects non-upscale models (image generators, video generators, LLMs, unknown, inactive)", async () => {
      let runCount = 0;
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel() {
            runCount += 1;
            return { url: "https://should-not-run.cdn/x.png" };
          },
        },
      });

      for (const nonUpscaleModel of ["z_image_turbo", "kling_3_0_pro", "gemini_3_1_flash_lite"]) {
        const res = await engine.runFlow({
          userId: "u-sec",
          flow: makeUpscaleFlow({
            model: nonUpscaleModel,
            media: "https://provider.cdn/in/a.png",
          }),
        });
        assert.equal(res.status, "failed", `${nonUpscaleModel} must be rejected`);
        assert.equal(res.errorSummary.code, "FLOW_MODEL_DOMAIN_MISMATCH");
        assert.equal(res.errorSummary.kind, "permanent");
      }

      const unknownRes = await engine.runFlow({
        userId: "u-sec",
        flow: makeUpscaleFlow({
          model: "non_existent_upscaler",
          media: "https://provider.cdn/in/a.png",
        }),
      });
      assert.equal(unknownRes.status, "failed");
      assert.equal(unknownRes.errorSummary.code, "FLOW_MODEL_NOT_FOUND");

      // Inactive upscale model rejected
      const { engine: inactiveEngine } = createTestFlowEngine({
        models: {
          getModelSchema: () => ({
            id: "old_upscaler",
            domain: "upscale",
            tasks: ["image_upscale"],
            status: "deprecated",
            parameters: { input_image: { type: "string", required: true } },
          }),
          async runModel() {
            runCount += 1;
            return { url: "https://should-not-run.cdn/x.png" };
          },
        },
      });
      const inactiveRes = await inactiveEngine.runFlow({
        userId: "u-sec",
        flow: makeUpscaleFlow({
          model: "old_upscaler",
          media: "https://provider.cdn/in/a.png",
        }),
      });
      assert.equal(inactiveRes.status, "failed");
      assert.equal(inactiveRes.errorSummary.code, "FLOW_MODEL_INVALID");
      assert.equal(runCount, 0);
    });

    it("blocks SSRF / private / non-HTTP URLs, array media inputs, and invalid model config values", async () => {
      let runCount = 0;
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel() {
            runCount += 1;
            return { url: "https://should-not-run.cdn/x.png" };
          },
        },
      });

      for (const badMedia of [
        "http://127.0.0.1/a.png",
        "http://localhost:3000/a.png",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/private.mp4",
        "http://[::1]/a.png",
        "file:///etc/passwd",
        "https://user:pass@cdn.example.com/a.png",
        ["https://cdn.example.com/a.png"],
      ]) {
        const res = await engine.runFlow({
          userId: "u-ssrf",
          flow: makeUpscaleFlow({
            model: "magnific_precision_upscaler_v2",
            media: badMedia,
          }),
        });
        assert.equal(res.status, "failed", `media "${JSON.stringify(badMedia)}" must be rejected`);
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }

      // Invalid enum value inside config fails validateModelInputs
      const badConfig = await engine.runFlow({
        userId: "u-ssrf",
        flow: makeUpscaleFlow({
          model: "magnific_precision_upscaler_v2",
          media: "https://provider.cdn/in/a.png",
          config: { scale_factor: 99 },
        }),
      });
      assert.equal(badConfig.status, "failed");
      assert.equal(badConfig.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
      assert.equal(runCount, 0);
    });
  });

  describe("4. Full 3-node pipeline: media.image@1 -> media.upscale@1 -> workspace.save_media@1", () => {
    it("generates an image, upscales it, and persists the upscaled result to workspace", async () => {
      const workspace = createFakeWorkspacePort();
      const { engine } = createTestFlowEngine({
        workspace,
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel({ modelId }) {
            if (modelId === "z_image_turbo") {
              return { images: [{ url: "https://provider.cdn/step1-base.png" }], durationMs: 100 };
            }
            if (modelId === "topaz_upscale_image_precision") {
              return { images: [{ url: "https://provider.cdn/step2-upscaled-4x.png" }], durationMs: 250 };
            }
            throw new Error(`Unexpected model: ${modelId}`);
          },
        },
      });

      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_gen",
            type: "media.image",
            typeVersion: 1,
            params: {
              model: "z_image_turbo",
              prompt: "Ancient Roman amphitheatre of El Jem at golden hour",
            },
          },
          {
            id: "n_up",
            type: "media.upscale",
            typeVersion: 1,
            params: {
              model: "topaz_upscale_image_precision",
              media: "{{ $json.url }}",
              config: { scale_factor: 4, sharpen: 0.3 },
            },
          },
          {
            id: "n_save",
            type: "workspace.save_media",
            typeVersion: 1,
            params: {
              url: "{{ $json.url }}",
              projectId: "{{ $trigger.projectId }}",
              folderId: "{{ $trigger.folderId }}",
            },
          },
        ],
        connections: {
          n_gen: { main: [[{ node: "n_up", type: "main", index: 0 }]] },
          n_up: { main: [[{ node: "n_save", type: "main", index: 0 }]] },
        },
      };

      const res = await engine.runFlow({
        userId: "u-chain",
        allowSystemNodes: true,
        input: { projectId: "proj-1", folderId: "folder-1" },
        flow,
      });

      assert.equal(res.status, "completed");
      assert.equal(workspace.calls.length, 1);
      assert.deepEqual(workspace.calls[0], {
        userId: "u-chain",
        url: "https://provider.cdn/step2-upscaled-4x.png",
        projectId: "proj-1",
        folderId: "folder-1",
      });
      assert.equal(res.finalOutput.n_save.status, "completed");
      assert.match(res.finalOutput.n_save.url, /^https:\/\/storage\.test\//);
    });
  });
});
