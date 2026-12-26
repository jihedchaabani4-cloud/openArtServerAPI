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
import { getCatalog, runModel } from "#models/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

describe("System 7: Flow Engine — media.image@1 Public Node", () => {
  describe("1. Node Catalog (listNodeTypes) dynamic image model hydration", () => {
    it("exposes media.image with model, prompt, media, params and dynamically populates active image models from #models/tools", async () => {
      const { engine } = createTestFlowEngine({
        models: { getCatalog, runModel },
      });

      const nodes = await engine.listNodeTypes();
      const imageNode = nodes.find((n) => n.name === "media.image");
      assert.ok(imageNode, "media.image must be registered in public node catalog");
      assert.equal(imageNode.version, 1);
      assert.equal(imageNode.visibility, "public");
      assert.deepEqual(
        imageNode.properties.map((p) => p.key),
        ["model", "prompt", "media", "params"]
      );

      const modelProp = imageNode.properties[0];
      assert.equal(modelProp.type, "model_select");
      assert.equal(modelProp.modelDomain, "image");
      assert.equal(modelProp.required, true);
      assert.ok(Array.isArray(modelProp.options) && modelProp.options.length >= 20);
      assert.ok(modelProp.options.some((o) => o.value === "gemini_image_3_1_flash"));
      assert.ok(modelProp.options.some((o) => o.value === "seedream_5_5"));
      assert.ok(modelProp.options.some((o) => o.value === "ideogram_4"));
      // Must NOT leak LLM or video models into media.image options
      assert.equal(modelProp.options.some((o) => o.value === "gemini_3_1_flash_lite"), false);
      assert.equal(modelProp.options.some((o) => o.value === "kling_3_0_pro"), false);
    });
  });

  describe("2. Parameter forwarding (prompt + media + model + arbitrary generation params without node-side validation)", () => {
    it("forwards prompt, media, model, and arbitrary nested or flat generation params straight to runModel and returns { url, mimeType }", async () => {
      const receivedCalls = [];
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          async runModel(req) {
            receivedCalls.push(req);
            return {
              images: [{ url: "https://provider.cdn/out/sunset.webp" }],
              model: req.modelId,
              durationMs: 320,
            };
          },
        },
      });

      // Case A: top-level model + nested params + expression resolution across core.text -> media.image
      const nestedFlow = {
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
              model: "gemini_image_3_1_flash",
              prompt: '{{ $node["n_prompt"].json.text }}',
              media: ["https://cdn.test/ref-a.png", "https://cdn.test/ref-b.png"],
              params: {
                aspect_ratio: "{{ $trigger.ratio }}",
                resolution: "2k",
                unvalidated_future_knob: "pass-through-ok",
              },
            },
          },
        ],
        connections: {
          n_prompt: { main: [[{ node: "n_img", type: "main", index: 0 }]] },
        },
      };

      const resA = await engine.runFlow({
        userId: "u-img-1",
        flow: nestedFlow,
        input: { subject: "Sidi Bou Said", ratio: "16:9" },
      });

      assert.equal(resA.status, "completed");
      assert.deepEqual(resA.finalOutput, {
        n_img: { url: "https://provider.cdn/out/sunset.webp", mimeType: "image/webp" },
      });
      assert.equal(receivedCalls.length, 1);
      assert.equal(receivedCalls[0].modelId, "gemini_image_3_1_flash");
      assert.equal(receivedCalls[0].prompt, "Cinematic shot of Sidi Bou Said");
      assert.deepEqual(receivedCalls[0].images, ["https://cdn.test/ref-a.png", "https://cdn.test/ref-b.png"]);
      assert.deepEqual(receivedCalls[0].params, {
        aspect_ratio: "16:9",
        resolution: "2k",
        unvalidated_future_knob: "pass-through-ok",
      });
      assert.equal(receivedCalls[0].userId, "u-img-1");
      assert.ok(receivedCalls[0].abortSignal instanceof AbortSignal);

      // Case B: model nested inside params + single media string + flat passthrough keys
      const flatAndNestedModelFlow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_img_2",
            type: "media.image",
            typeVersion: 1,
            params: {
              prompt: "Minimalist poster",
              media: "https://cdn.test/single-ref.jpg",
              params: {
                model: "seedream_5_5",
                background: "transparent",
                output_format: "jpeg",
              },
              aspect_ratio: "9:16",
            },
          },
        ],
        connections: {},
      };

      const resB = await engine.runFlow({ userId: "u-img-1", flow: flatAndNestedModelFlow });
      assert.equal(resB.status, "completed");
      assert.equal(receivedCalls.length, 2);
      assert.equal(receivedCalls[1].modelId, "seedream_5_5");
      assert.deepEqual(receivedCalls[1].images, ["https://cdn.test/single-ref.jpg"]);
      assert.deepEqual(receivedCalls[1].params, {
        background: "transparent",
        output_format: "jpeg",
        aspect_ratio: "9:16",
      });
    });

    it("maps single media URL to params.input_image for input_image-only models (e.g. ideogram_4) and supports chaining media.image -> media.image", async () => {
      const receivedCalls = [];
      let callCount = 0;
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          async runModel(req) {
            receivedCalls.push(req);
            callCount += 1;
            return {
              images: [{ url: `https://provider.cdn/gen-${callCount}.png`, mimeType: "image/png" }],
            };
          },
        },
      });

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
              params: { aspect_ratio: "1:1" },
            },
          },
          {
            id: "n_edit",
            type: "media.image",
            typeVersion: 1,
            params: {
              model: "ideogram_4",
              prompt: "Stylize portrait",
              // Pass upstream image URL expression directly as media (and test object { url } form too)
              media: { url: "{{ $json.url }}" },
              params: { aspect_ratio: "1:1" },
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
        n_edit: { url: "https://provider.cdn/gen-2.png", mimeType: "image/png" },
      });
      assert.equal(receivedCalls.length, 2);
      assert.equal(receivedCalls[0].images, undefined, "Text-to-image call without media must not send images");
      assert.equal(receivedCalls[1].images, undefined, "input_image-only model should receive params.input_image instead of images[]");
      assert.equal(receivedCalls[1].params.input_image, "https://provider.cdn/gen-1.png");
    });

    it("returns { url, mimeType, images } when a model outputs multiple images and fails cleanly if no URL is returned", async () => {
      const { engine: multiEngine } = createTestFlowEngine({
        models: {
          async runModel() {
            return {
              images: [
                { url: "https://provider.cdn/1.png" },
                { url: "https://provider.cdn/2.jpg" },
              ],
            };
          },
        },
      });

      const multiRes = await multiEngine.runFlow({
        userId: "u-multi",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_batch",
              type: "media.image",
              typeVersion: 1,
              params: { model: "seedream_5_5", prompt: "Two variants", params: { output_count: 2 } },
            },
          ],
          connections: {},
        },
      });

      assert.equal(multiRes.status, "completed");
      assert.deepEqual(multiRes.finalOutput, {
        n_batch: {
          url: "https://provider.cdn/1.png",
          mimeType: "image/png",
          images: [
            { url: "https://provider.cdn/1.png", mimeType: "image/png" },
            { url: "https://provider.cdn/2.jpg", mimeType: "image/jpeg" },
          ],
        },
      });

      const { engine: emptyEngine } = createTestFlowEngine({
        models: { async runModel() { return { images: [] }; } },
      });
      const emptyRes = await emptyEngine.runFlow({
        userId: "u-empty",
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_empty", type: "media.image", typeVersion: 1, params: { model: "seedream_5_5", prompt: "Empty" } }],
          connections: {},
        },
      });
      assert.equal(emptyRes.status, "failed");
      assert.equal(emptyRes.errorSummary.code, "FLOW_IMAGE_OUTPUT_MISSING");
      assert.equal(emptyRes.errorSummary.kind, "permanent");
    });
  });

  describe("3. Real #models/tools runModel validation & execution boundary (zero live network calls)", () => {
    it("executes real #models/tools runModel for seedream_5_5 and delegates parameter validation (e.g. bad aspect_ratio) directly to runModel", async () => {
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
          runModel: (args) =>
            runModel({
              ...args,
              runtimeExecutor: fakeRuntimeExecutor,
              credential: "test-fake-key",
            }),
        },
      });

      // 1. Valid model params pass through media.image -> runModel -> provider payload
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
                model: "seedream_5_5",
                prompt: "Futuristic Medina at dawn",
                params: {
                  aspect_ratio: "16:9",
                  resolution: "2k",
                  output_format: "png",
                },
              },
            },
          ],
          connections: {},
        },
      });

      assert.equal(validRes.status, "completed");
      assert.deepEqual(validRes.finalOutput, {
        n_img: { url: "https://runway.cdn/generated/final-image.png", mimeType: "image/png" },
      });
      assert.equal(capturedExecutions.length, 1);
      assert.equal(capturedExecutions[0].modelId, "seedream_5_5");

      // 2. Invalid model-specific param (bad aspect_ratio) is caught by real #models/tools runModel (not hardcoded in imageNode)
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
                params: { aspect_ratio: "99:1" },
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
      assert.equal(capturedExecutions.length, 1, "Provider must not be called when runModel rejects invalid params");

      // 3. Unknown model ID fails with permanent FLOW_MODEL_NOT_FOUND from runModel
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

    it("rejects non-image models (LLM / video), missing models port, invalid base params, and preserves transient upstream errors with zero retries", async () => {
      let runModelCalls = 0;
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          async runModel() {
            runModelCalls += 1;
            throw Object.assign(new Error("Upstream rate limit"), { statusCode: 429, code: "RATE_LIMITED" });
          },
        },
      });

      // Non-image domain model rejected before runModel
      for (const wrongModel of ["gemini_3_1_flash_lite", "kling_3_0_pro"]) {
        const res = await engine.runFlow({
          userId: "u-domain",
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_img", type: "media.image", typeVersion: 1, params: { model: wrongModel, prompt: "hello" } }],
            connections: {},
          },
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_MODEL_DOMAIN_MISMATCH");
        assert.equal(res.errorSummary.kind, "permanent");
      }
      assert.equal(runModelCalls, 0);

      // Missing model or blank prompt fails schema validation
      for (const badParams of [{ prompt: "no model" }, { model: "seedream_5_5", prompt: "   " }]) {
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
