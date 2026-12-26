/**
 * Public-seam tests for `media.image@1` (Image Generation Node).
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `#models/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FlowValidationError, isTransientFlowError } from "#flow-engine/tools";
import { getCatalog, getModelSchema, runModel, validateModelInputs } from "#models/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

describe("System 7: Flow Engine — media.image@1 Public Node", () => {
  describe("1. Node Catalog (listNodeTypes) contract", () => {
    it("exposes media.image with 4 params (model, prompt, config, media) and dynamically populates active image models", async () => {
      const { engine } = createTestFlowEngine({
        models: { getCatalog, getModelSchema, validateModelInputs, runModel },
      });

      const nodes = await engine.listNodeTypes();
      const imageNode = nodes.find((n) => n.name === "media.image");
      assert.ok(imageNode, "media.image must be registered in public node catalog");
      assert.equal(imageNode.version, 1);
      assert.equal(imageNode.visibility, "public");
      assert.deepEqual(
        imageNode.properties.map((p) => p.key),
        ["model", "prompt", "config", "media"]
      );

      const modelProp = imageNode.properties[0];
      assert.equal(modelProp.type, "model_select");
      assert.equal(modelProp.modelDomain, "image");
      assert.equal(modelProp.required, true);
      assert.ok(Array.isArray(modelProp.options) && modelProp.options.length >= 20);
      assert.ok(modelProp.options.some((o) => o.value === "gemini_image_3_1_flash"));
      assert.ok(modelProp.options.some((o) => o.value === "seedream_5_5"));
      assert.ok(modelProp.options.some((o) => o.value === "z_image_turbo"));
      // Must NOT leak non-image models into media.image options
      assert.equal(modelProp.options.some((o) => o.value === "gemini_3_1_flash_lite"), false);
      assert.equal(modelProp.options.some((o) => o.value === "kling_3_0_pro"), false);

      assert.equal(imageNode.properties[1].required, true);
      assert.equal(imageNode.properties[2].required, false);
      assert.equal(imageNode.properties[3].required, false);
      assert.equal(imageNode.properties[3].type, "url_list");
    });
  });

  describe("2. Config filtering & security (strips extra/foreign/reserved config keys, keeps model-valid config, returns { url, status })", () => {
    it("filters config to keep ONLY keys belonging to the selected model and strips extra keys from other models + reserved bypass keys", async () => {
      const receivedCalls = [];
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel(req) {
            receivedCalls.push(req);
            return {
              images: [{ url: "https://provider.cdn/out/sunset.webp", mimeType: "image/webp" }],
              model: req.modelId,
              durationMs: 320,
            };
          },
        },
      });

      // z_image_turbo supports: prompt, resolution, aspect_ratio, seed, prompt_extend
      // It does NOT support: background, output_format, rendering_speed, unknown_extra, or images/prompt inside config
      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_prompt",
            type: "core.text",
            typeVersion: 1,
            params: { text: "Cinematic shot of {{ $trigger.subject }}" },
          },
          {
            id: "n_img",
            type: "media.image",
            typeVersion: 1,
            params: {
              model: "z_image_turbo",
              prompt: '{{ $node["n_prompt"].json.text }}',
              config: {
                aspect_ratio: "{{ $trigger.ratio }}",
                resolution: "1k",
                seed: 42,
                // Extra keys from another model / unknown / reserved bypass attempts -> must ALL be stripped!
                background: "transparent",
                output_format: "png",
                rendering_speed: "fast",
                output_count: 4,
                batch_size: 4,
                totally_extra_key: "strip-me",
                model: "seedream_5_5",
                prompt: "INJECTED_PROMPT",
                images: ["file:///etc/passwd"],
                input_image: "file:///etc/passwd",
              },
            },
          },
        ],
        connections: {
          n_prompt: { main: [[{ node: "n_img", type: "main", index: 0 }]] },
        },
      };

      const res = await engine.runFlow({
        userId: "u-filter",
        flow,
        input: { subject: "Sidi Bou Said", ratio: "16:9" },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput, {
        n_img: { url: "https://provider.cdn/out/sunset.webp", status: "completed" },
      });
      assert.deepEqual(Object.keys(res.finalOutput.n_img).sort(), ["status", "url"]);
      assert.equal(receivedCalls.length, 1);
      assert.equal(receivedCalls[0].modelId, "z_image_turbo");
      assert.equal(receivedCalls[0].prompt, "Cinematic shot of Sidi Bou Said");
      assert.equal(receivedCalls[0].images, undefined);
      assert.deepEqual(receivedCalls[0].params, {
        aspect_ratio: "16:9",
        resolution: "1k",
        seed: 42,
      });
      assert.equal(receivedCalls[0].userId, "u-filter");
      assert.ok(receivedCalls[0].abortSignal instanceof AbortSignal);
    });

    it("enforces strict http(s) URL list for media, blocks media on text-to-image-only models, and maps single URL to input_image for input_image-only models", async () => {
      const receivedCalls = [];
      let callCount = 0;
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel(req) {
            receivedCalls.push(req);
            callCount += 1;
            return {
              images: [{ url: `https://provider.cdn/gen-${callCount}.png` }],
            };
          },
        },
      });

      // Invalid media shapes & private/loopback SSRF URLs must be rejected strictly
      for (const badMedia of [
        "https://cdn.test/bare-string.png",
        { url: "https://cdn.test/object.png" },
        [{ url: "https://cdn.test/array-of-objects.png" }],
        ["not-a-url"],
        ["ftp://cdn.test/file.png"],
        ["file:///etc/passwd"],
        ["http://localhost:3000/secret.png"],
        ["http://127.0.0.1/secret.png"],
        ["http://169.254.169.254/latest/meta-data/"],
        ["http://10.0.0.5/internal.png"],
        ["http://192.168.1.10/lan.png"],
        ["http://172.16.0.1/private.png"],
        ["http://[::1]/loopback.png"],
        ["http://[::ffff:127.0.0.1]/mapped.png"],
        ["https://user:pass@cdn.test/creds.png"],
        Array.from({ length: 15 }, (_, i) => `https://cdn.test/ref-${i}.png`),
        [123],
        null,
      ]) {
        const badRes = await engine.runFlow({
          userId: "u-media-strict",
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_bad_media",
                type: "media.image",
                typeVersion: 1,
                params: {
                  model: "seedream_5_5",
                  prompt: "Check media strictness",
                  media: badMedia,
                },
              },
            ],
            connections: {},
          },
        });
        assert.equal(badRes.status, "failed", `Expected failure for media=${JSON.stringify(badMedia)}`);
        assert.equal(badRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }

      // Text-to-image-only model (z_image_turbo) rejects reference media fail-closed
      const t2iMediaRes = await engine.runFlow({
        userId: "u-media-strict",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_t2i",
              type: "media.image",
              typeVersion: 1,
              params: {
                model: "z_image_turbo",
                prompt: "No media supported",
                media: ["https://cdn.test/ref.png"],
              },
            },
          ],
          connections: {},
        },
      });
      assert.equal(t2iMediaRes.status, "failed");
      assert.equal(t2iMediaRes.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");

      // input_image-only model (ideogram_4) rejects > 1 reference media URL
      const tooManyMediaRes = await engine.runFlow({
        userId: "u-media-strict",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_two",
              type: "media.image",
              typeVersion: 1,
              params: {
                model: "ideogram_4",
                prompt: "Too many refs",
                media: ["https://cdn.test/a.png", "https://cdn.test/b.png"],
              },
            },
          ],
          connections: {},
        },
      });
      assert.equal(tooManyMediaRes.status, "failed");
      assert.equal(tooManyMediaRes.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
      assert.equal(receivedCalls.length, 0);

      // Chained media.image -> media.image with media: ["{{ $json.url }}"] and input_image-only model (ideogram_4)
      const chainedFlow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_base",
            type: "media.image",
            typeVersion: 1,
            params: {
              model: "z_image_turbo",
              prompt: "Base portrait",
              config: { aspect_ratio: "1:1" },
            },
          },
          {
            id: "n_edit",
            type: "media.image",
            typeVersion: 1,
            params: {
              model: "ideogram_4",
              prompt: "Stylize portrait",
              config: { aspect_ratio: "1:1", background: "transparent" }, // background stripped automatically!
              media: ["{{ $json.url }}"],
            },
          },
        ],
        connections: {
          n_base: { main: [[{ node: "n_edit", type: "main", index: 0 }]] },
        },
      };

      const res = await engine.runFlow({ userId: "u-chain", flow: chainedFlow });
      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput, {
        n_edit: { url: "https://provider.cdn/gen-2.png", status: "completed" },
      });
      assert.equal(receivedCalls.length, 2);
      assert.equal(receivedCalls[0].images, undefined);
      assert.equal(receivedCalls[1].images, undefined);
      assert.deepEqual(receivedCalls[1].params, {
        aspect_ratio: "1:1",
        input_image: "https://provider.cdn/gen-1.png",
      });
    });

    it("fails cleanly with FLOW_IMAGE_OUTPUT_MISSING when model returns no URL", async () => {
      const { engine } = createTestFlowEngine({
        models: { getCatalog, getModelSchema, validateModelInputs, async runModel() { return { images: [] }; } },
      });
      const res = await engine.runFlow({
        userId: "u-empty",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_empty",
              type: "media.image",
              typeVersion: 1,
              params: { model: "seedream_5_5", prompt: "Empty" },
            },
          ],
          connections: {},
        },
      });
      assert.equal(res.status, "failed");
      assert.equal(res.errorSummary.code, "FLOW_IMAGE_OUTPUT_MISSING");
      assert.equal(res.errorSummary.kind, "permanent");
    });
  });

  describe("3. Real #models/tools runModel security, filtering & execution boundary (zero live network calls)", () => {
    it("filters extra config keys, executes real #models/tools runModel (including aliases), and rejects invalid values for valid model keys", async () => {
      const capturedExecutions = [];
      const fakeRuntimeExecutor = {
        async execute(req) {
          capturedExecutions.push(req);
          return {
            output: ["https://runway.cdn/generated/final-image.png"],
          };
        },
      };

      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          runModel: (args) =>
            runModel({
              ...args,
              runtimeExecutor: fakeRuntimeExecutor,
              credential: "test-fake-key",
            }),
        },
      });

      // 1. Alias "seedream-5.5" + valid keys + extra foreign key ("rendering_speed") -> extra stripped, valid runs cleanly!
      const validRes = await engine.runFlow({
        userId: "u-real-img",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_img",
              type: "media.image",
              typeVersion: 1,
              params: {
                model: "seedream-5.5",
                prompt: "Futuristic Medina at dawn",
                config: {
                  aspect_ratio: "16:9",
                  resolution: "2k",
                  output_format: "png",
                  output_count: 4,
                  rendering_speed: "extra-from-ideogram-must-be-filtered",
                },
              },
            },
          ],
          connections: {},
        },
      });

      assert.equal(validRes.status, "completed");
      assert.deepEqual(validRes.finalOutput, {
        n_img: { url: "https://runway.cdn/generated/final-image.png", status: "completed" },
      });
      assert.equal(capturedExecutions.length, 1);
      assert.equal(capturedExecutions[0].modelId, "seedream-5.5");

      // 2. Valid key for seedream_5_5 (aspect_ratio) with INVALID enum value ("99:1") -> rejected fail-closed!
      const badRatioRes = await engine.runFlow({
        userId: "u-real-img",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_bad_ratio",
              type: "media.image",
              typeVersion: 1,
              params: {
                model: "seedream_5_5",
                prompt: "Bad ratio test",
                config: { aspect_ratio: "99:1" },
              },
            },
          ],
          connections: {},
        },
      });

      assert.equal(badRatioRes.status, "failed");
      assert.equal(badRatioRes.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
      assert.equal(badRatioRes.errorSummary.kind, "permanent");
      assert.equal(badRatioRes.errorSummary.nodeId, "n_bad_ratio");
      assert.equal(capturedExecutions.length, 1, "Provider must not be called when model config value is invalid");

      // 3. Unknown model ID fails closed with FLOW_MODEL_NOT_FOUND
      const unknownModelRes = await engine.runFlow({
        userId: "u-real-img",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_unknown",
              type: "media.image",
              typeVersion: 1,
              params: { model: "totally_unknown_image_model", prompt: "Hi" },
            },
          ],
          connections: {},
        },
      });
      assert.equal(unknownModelRes.status, "failed");
      assert.equal(unknownModelRes.errorSummary.code, "FLOW_MODEL_NOT_FOUND");
      assert.equal(unknownModelRes.errorSummary.kind, "permanent");
    });

    it("rejects non-image models (LLM / video / alias), missing models port, invalid base params, and preserves transient upstream errors with zero retries", async () => {
      let runModelCalls = 0;
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel() {
            runModelCalls += 1;
            throw Object.assign(new Error("Upstream rate limit"), { statusCode: 429, code: "RATE_LIMITED" });
          },
        },
      });

      // Non-image domain models (both canonical IDs AND aliases!) rejected before runModel
      for (const wrongModel of ["gemini_3_1_flash_lite", "gemini-3.1-flash-lite", "kling_3_0_pro"]) {
        const res = await engine.runFlow({
          userId: "u-domain",
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_img",
                type: "media.image",
                typeVersion: 1,
                params: { model: wrongModel, prompt: "hello" },
              },
            ],
            connections: {},
          },
        });
        assert.equal(res.status, "failed", `Expected domain rejection for "${wrongModel}"`);
        assert.equal(res.errorSummary.code, "FLOW_MODEL_DOMAIN_MISMATCH");
        assert.equal(res.errorSummary.kind, "permanent");
      }
      assert.equal(runModelCalls, 0);

      // Missing model, blank prompt, or > 16 KB prompt fails schema validation
      for (const badParams of [
        { prompt: "no model" },
        { model: "   ", prompt: "blank model" },
        { model: "seedream_5_5", prompt: "   " },
        { model: "seedream_5_5", prompt: "a".repeat(16_385) },
      ]) {
        const res = await engine.runFlow({
          userId: "u-val",
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_img", type: "media.image", typeVersion: 1, params: badParams }],
            connections: {},
          },
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
        assert.equal(res.errorSummary.kind, "permanent");
      }
      assert.equal(runModelCalls, 0);

      // Transient 429 error propagates with zero retries and skips downstream
      const transientRes = await engine.runFlow({
        userId: "u-429",
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_img", type: "media.image", typeVersion: 1, params: { model: "seedream_5_5", prompt: "retry check" } },
            { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "after" } },
          ],
          connections: { n_img: { main: [[{ node: "n_after", type: "main", index: 0 }]] } },
        },
      });
      assert.equal(runModelCalls, 1);
      assert.equal(transientRes.status, "failed");
      assert.equal(transientRes.errorSummary.kind, "transient");
      assert.equal(transientRes.nodeSummaries.n_after.status, "skipped");
      assert.equal(isTransientFlowError(new FlowValidationError("x")), false);

      // Missing models port fails closed
      const { engine: noModels } = createTestFlowEngine({ models: null });
      const missingPortRes = await noModels.runFlow({
        userId: "u-no-models",
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_img", type: "media.image", typeVersion: 1, params: { model: "seedream_5_5", prompt: "hi" } }],
          connections: {},
        },
      });
      assert.equal(missingPortRes.status, "failed");
      assert.equal(missingPortRes.errorSummary.code, "FLOW_MODELS_PORT_UNAVAILABLE");
      assert.equal(missingPortRes.errorSummary.kind, "permanent");
    });
  });
});
