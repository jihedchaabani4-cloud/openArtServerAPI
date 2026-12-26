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
  describe("1. Node Catalog (listNodeTypes) contract", () => {
    it("exposes media.image with exactly 3 params (prompt, config, media) — no top-level model param", async () => {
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
        ["prompt", "config", "media"]
      );
      assert.equal(imageNode.properties.some((p) => p.key === "model"), false);
      assert.equal(imageNode.properties[0].required, true);
      assert.equal(imageNode.properties[1].required, true);
      assert.equal(imageNode.properties[2].required, false);
      assert.equal(imageNode.properties[2].type, "url_list");
    });
  });

  describe("2. Parameter forwarding (prompt + config{model, ...} + optional media URL list) and { url, status } output only", () => {
    it("forwards prompt, config (model + arbitrary model config), and media URL list straight to runModel and returns ONLY { url, status }", async () => {
      const receivedCalls = [];
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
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
              prompt: '{{ $node["n_prompt"].json.text }}',
              config: {
                model: "gemini_image_3_1_flash",
                aspect_ratio: "{{ $trigger.ratio }}",
                resolution: "2k",
                unvalidated_future_knob: "pass-through-ok",
              },
              media: ["https://cdn.test/ref-a.png", "https://cdn.test/ref-b.png"],
            },
          },
        ],
        connections: {
          n_prompt: { main: [[{ node: "n_img", type: "main", index: 0 }]] },
        },
      };

      const res = await engine.runFlow({
        userId: "u-img-1",
        flow,
        input: { subject: "Sidi Bou Said", ratio: "16:9" },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput, {
        n_img: { url: "https://provider.cdn/out/sunset.webp", status: "completed" },
      });
      assert.deepEqual(Object.keys(res.finalOutput.n_img).sort(), ["status", "url"]);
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
    });

    it("accepts ONLY a list of http(s) URLs in media (rejects strings, objects, non-URLs, ftp) and supports chaining media.image -> media.image", async () => {
      const receivedCalls = [];
      let callCount = 0;
      const { engine } = createTestFlowEngine({
        models: {
          getCatalog,
          async runModel(req) {
            receivedCalls.push(req);
            callCount += 1;
            return {
              images: [{ url: `https://provider.cdn/gen-${callCount}.png` }],
            };
          },
        },
      });

      // Invalid media shapes must be rejected strictly
      for (const badMedia of [
        "https://cdn.test/bare-string.png",
        { url: "https://cdn.test/object.png" },
        [{ url: "https://cdn.test/array-of-objects.png" }],
        ["not-a-url"],
        ["ftp://cdn.test/file.png"],
        ["file:///etc/passwd"],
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
                  prompt: "Check media strictness",
                  config: { model: "seedream_5_5" },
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
      assert.equal(receivedCalls.length, 0);

      // Top-level model param must also be rejected (model belongs inside config)
      const badTopLevelModel = await engine.runFlow({
        userId: "u-strict",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_bad",
              type: "media.image",
              typeVersion: 1,
              params: {
                model: "seedream_5_5",
                prompt: "Should reject top-level model",
                config: { model: "seedream_5_5" },
              },
            },
          ],
          connections: {},
        },
      });
      assert.equal(badTopLevelModel.status, "failed");
      assert.equal(badTopLevelModel.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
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
              prompt: "Base portrait",
              config: { model: "z_image_turbo", aspect_ratio: "1:1" },
            },
          },
          {
            id: "n_edit",
            type: "media.image",
            typeVersion: 1,
            params: {
              prompt: "Stylize portrait",
              config: { model: "ideogram_4", aspect_ratio: "1:1" },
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
      assert.equal(receivedCalls[1].params.input_image, "https://provider.cdn/gen-1.png");
    });

    it("fails cleanly with FLOW_IMAGE_OUTPUT_MISSING when model returns no URL", async () => {
      const { engine } = createTestFlowEngine({
        models: { async runModel() { return { images: [] }; } },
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
              params: { prompt: "Empty", config: { model: "seedream_5_5" } },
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
                prompt: "Futuristic Medina at dawn",
                config: {
                  model: "seedream_5_5",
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
        n_img: { url: "https://runway.cdn/generated/final-image.png", status: "completed" },
      });
      assert.equal(capturedExecutions.length, 1);
      assert.equal(capturedExecutions[0].modelId, "seedream_5_5");

      // 2. Invalid model-specific param (bad aspect_ratio) is caught by real #models/tools runModel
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
                prompt: "Bad ratio test",
                config: { model: "seedream_5_5", aspect_ratio: "99:1" },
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
              params: { prompt: "Hi", config: { model: "totally_unknown_image_model" } },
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
            nodes: [
              {
                id: "n_img",
                type: "media.image",
                typeVersion: 1,
                params: { prompt: "hello", config: { model: wrongModel } },
              },
            ],
            connections: {},
          },
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_MODEL_DOMAIN_MISMATCH");
        assert.equal(res.errorSummary.kind, "permanent");
      }
      assert.equal(runModelCalls, 0);

      // Missing config, missing config.model, or blank prompt fails schema validation
      for (const badParams of [
        { prompt: "no config" },
        { prompt: "no model", config: { aspect_ratio: "1:1" } },
        { prompt: "   ", config: { model: "seedream_5_5" } },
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
            { id: "n_img", type: "media.image", typeVersion: 1, params: { prompt: "retry check", config: { model: "seedream_5_5" } } },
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
          nodes: [{ id: "n_img", type: "media.image", typeVersion: 1, params: { prompt: "hi", config: { model: "seedream_5_5" } } }],
          connections: {},
        },
      });
      assert.equal(missingPortRes.status, "failed");
      assert.equal(missingPortRes.errorSummary.code, "FLOW_MODELS_PORT_UNAVAILABLE");
      assert.equal(missingPortRes.errorSummary.kind, "permanent");
    });
  });
});
