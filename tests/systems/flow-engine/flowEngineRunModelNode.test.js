/**
 * Public-seam tests for `models.run@1` (Universal Schema-Driven Model Runner Public Base Node).
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `#models/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { baseLogger } from "#shared";
import { getCatalog, getModelSchema, validateModelInputs } from "#models/tools";
import { createTestFlowEngine, createFakeWorkspacePort } from "../../helpers/flowEngineFakes.js";

function createModelHarness(runHandler) {
  const calls = [];
  const workspace = createFakeWorkspacePort();
  const { engine } = createTestFlowEngine({
    workspace,
    models: {
      getCatalog,
      getModelSchema,
      validateModelInputs,
      async runModel(req) {
        calls.push(structuredClone(req));
        return runHandler(req);
      },
    },
  });
  return { engine, calls, workspace };
}

describe("System 7: Flow Engine — models.run@1 Universal Schema-Driven Model Runner", () => {
  describe("1. Catalog contract & all-active model hydration", () => {
    it("exposes models.run@1 publicly with [model, config] and hydrates >= 100 active models across all domains", async () => {
      const { engine } = createModelHarness(async () => ({ images: [{ url: "https://cdn.test/x.png" }] }));
      const nodes = await engine.listNodeTypes();
      const runNode = nodes.find((n) => n.name === "models.run");

      assert.ok(runNode, "models.run must be registered in public node catalog");
      assert.equal(runNode.version, 1);
      assert.equal(runNode.layer, "base");
      assert.equal(runNode.displayName, "Run Model");
      assert.equal(runNode.category, "models");
      assert.deepEqual(runNode.capabilities, ["models.run"]);
      assert.equal(runNode.defaultTimeoutMs, 600_000);
      assert.deepEqual(runNode.inputs, [
        { key: "main", type: "main", displayName: "Input", required: false },
      ]);
      assert.deepEqual(runNode.outputs, [
        { key: "main", type: "main", displayName: "Model Output" },
      ]);
      assert.deepEqual(
        runNode.properties.map((p) => p.key),
        ["model", "config"]
      );

      const modelProp = runNode.properties[0];
      assert.equal(modelProp.type, "model_select");
      assert.equal(modelProp.required, true);
      assert.equal("modelDomain" in modelProp, false);
      assert.equal("modelTasks" in modelProp, false);
      assert.ok(Array.isArray(modelProp.options) && modelProp.options.length >= 100);

      const domains = new Set(modelProp.options.map((o) => o.domain));
      for (const expectedDomain of ["video", "image", "upscale", "remove_background", "llm"]) {
        assert.ok(domains.has(expectedDomain), `Expected domain "${expectedDomain}" in models.run options`);
      }
      assert.ok(modelProp.options.some((o) => o.value === "seedance_2" && o.domain === "video"));
      assert.ok(modelProp.options.some((o) => o.value === "genjutsu_motion_transfer" && o.domain === "video"));
      assert.ok(modelProp.options.some((o) => o.value === "z_image_turbo" && o.domain === "image"));
      assert.ok(modelProp.options.some((o) => o.value === "ben_v2_remove_background" && o.domain === "remove_background"));
      assert.ok(modelProp.options.some((o) => o.value === "magnific_precision_upscaler_v2" && o.domain === "upscale"));
      assert.ok(modelProp.options.some((o) => o.value === "gemini_3_1_flash_lite" && o.domain === "llm"));
    });
  });

  describe("2. Video models (seedance_2, promptless genjutsu_motion_transfer, genjutsu_restyle)", () => {
    it("runs seedance_2 with prompt, keyframes, references, duration, resolution, and generate_audio", async () => {
      const { engine, calls } = createModelHarness(async () => ({
        videos: [{ url: "https://provider.cdn/video/seedance-out.mp4" }],
        durationMs: 4200,
      }));

      // Verify providerDurationMs is forwarded to FlowExecutor structured node-completion log
      const capturedLogs = [];
      const origInfo = baseLogger.info;
      baseLogger.info = function (obj, msg) {
        capturedLogs.push({ obj, msg });
        return origInfo.call(this, obj, msg);
      };
      let res;
      try {
        res = await engine.runFlow({
          userId: "u-vid",
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_vid",
                type: "models.run",
                typeVersion: 1,
                params: {
                  model: "seedance_2",
                  config: {
                    prompt: "Drone shot over Carthage at golden hour",
                    input_image: "https://cdn.example.com/start.png",
                    last_frame: "https://cdn.example.com/end.png",
                    reference_images: ["https://cdn.example.com/ref1.png"],
                    duration: 5,
                    resolution: "720p",
                    generate_audio: true,
                  },
                },
              },
            ],
            connections: {},
          },
          input: {},
        });
      } finally {
        baseLogger.info = origInfo;
      }

      assert.equal(res.status, "completed");
      const completedLog = capturedLogs.find(
        (entry) =>
          (entry.msg === "FLOW_NODE_COMPLETED" || String(entry.msg).includes("FLOW_NODE_COMPLETED")) &&
          entry.obj?.nodeId === "n_vid"
      );
      assert.ok(completedLog, "Expected structured FLOW_NODE_COMPLETED log for n_vid");
      assert.equal(completedLog.obj.providerDurationMs, 4200);
      assert.deepEqual(res.finalOutput.n_vid, {
        result: "https://provider.cdn/video/seedance-out.mp4",
        status: "completed",
      });
      assert.deepEqual(Object.keys(res.finalOutput.n_vid).sort(), ["result", "status"]);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].modelId, "seedance_2");
      assert.equal(calls[0].prompt, "Drone shot over Carthage at golden hour");
      assert.deepEqual(calls[0].params, {
        input_image: "https://cdn.example.com/start.png",
        last_frame: "https://cdn.example.com/end.png",
        reference_images: ["https://cdn.example.com/ref1.png"],
        duration: 5,
        resolution: "720p",
        generate_audio: true,
      });
    });

    it("runs promptless genjutsu_motion_transfer and genjutsu_restyle with zero prompt", async () => {
      const { engine, calls } = createModelHarness(async (req) => ({
        videos: [{ url: `https://provider.cdn/${req.modelId}.mp4` }],
      }));

      const motionRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_motion",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "genjutsu_motion_transfer",
                config: {
                  input_video: "https://cdn.example.com/driver.mp4",
                  images: ["https://cdn.example.com/target.png"],
                },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(motionRes.status, "completed");
      assert.deepEqual(motionRes.finalOutput.n_motion, {
        result: "https://provider.cdn/genjutsu_motion_transfer.mp4",
        status: "completed",
      });
      assert.equal(calls[0].prompt, undefined);
      assert.deepEqual(calls[0].images, ["https://cdn.example.com/target.png"]);
      assert.deepEqual(calls[0].params, { input_video: "https://cdn.example.com/driver.mp4" });

      const restyleRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_restyle",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "genjutsu_restyle",
                config: {
                  preset_id: "anime_sakuga",
                  input_video: "https://cdn.example.com/raw.mp4",
                  images: ["https://cdn.example.com/style.png"],
                },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(restyleRes.status, "completed");
      assert.deepEqual(restyleRes.finalOutput.n_restyle, {
        result: "https://provider.cdn/genjutsu_restyle.mp4",
        status: "completed",
      });
      assert.equal(calls[1].prompt, undefined);
      assert.deepEqual(calls[1].images, ["https://cdn.example.com/style.png"]);
      assert.deepEqual(calls[1].params, {
        preset_id: "anime_sakuga",
        input_video: "https://cdn.example.com/raw.mp4",
      });
    });
  });

  describe("3. Multi-domain coverage (image, remove_background, upscale, llm)", () => {
    it("runs z_image_turbo, ben_v2_remove_background, magnific_precision_upscaler_v2, and gemini_3_1_flash_lite cleanly", async () => {
      const { engine, calls } = createModelHarness(async (req) => {
        if (req.modelId === "gemini_3_1_flash_lite") {
          return { content: "A crisp one-line answer.", durationMs: 80 };
        }
        return { images: [{ url: `https://provider.cdn/${req.modelId}.png` }], durationMs: 120 };
      });

      const imgRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_img",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "z_image_turbo",
                config: { prompt: "Minimalist studio lamp", aspect_ratio: "1:1", resolution: "1k" },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(imgRes.status, "completed");
      assert.deepEqual(imgRes.finalOutput.n_img, {
        result: "https://provider.cdn/z_image_turbo.png",
        status: "completed",
      });

      const bgRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_bg",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "ben_v2_remove_background",
                config: { input_image: "https://cdn.example.com/portrait.png", seed: 7 },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(bgRes.status, "completed");
      assert.deepEqual(bgRes.finalOutput.n_bg, {
        result: "https://provider.cdn/ben_v2_remove_background.png",
        status: "completed",
      });

      const upRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_up",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "magnific_precision_upscaler_v2",
                config: { input_image: "https://cdn.example.com/low.png", scale_factor: 4, flavor: "photo" },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(upRes.status, "completed");
      assert.deepEqual(upRes.finalOutput.n_up, {
        result: "https://provider.cdn/magnific_precision_upscaler_v2.png",
        status: "completed",
      });

      const llmRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_llm",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "gemini_3_1_flash_lite",
                config: {
                  system_prompt: "Be concise.",
                  prompt: "Describe http://localhost:3000 in one sentence.",
                  temperature: 0.2,
                  max_tokens: 128,
                },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(llmRes.status, "completed");
      assert.deepEqual(llmRes.finalOutput.n_llm, {
        result: "A crisp one-line answer.",
        status: "completed",
      });
      assert.deepEqual(Object.keys(llmRes.finalOutput.n_llm).sort(), ["result", "status"]);
      const llmCall = calls.at(-1);
      assert.equal(llmCall.prompt, "Describe http://localhost:3000 in one sentence.");
      assert.equal(llmCall.systemPrompt, "Be concise.");
      assert.deepEqual(llmCall.params, { temperature: 0.2, max_tokens: 128 });
    });
  });

  describe("4. Schema filtering, cross-parameter validation, SSRF, prototype security & error handling", () => {
    it("strips foreign/reserved config keys silently and enforces cross-parameter rules before calling runModel", async () => {
      const { engine, calls } = createModelHarness(async () => ({
        images: [{ url: "https://provider.cdn/out.png" }],
      }));

      // Foreign/reserved keys stripped silently on z_image_turbo
      const filteredRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_img",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "z_image_turbo",
                config: {
                  prompt: "Clean shot referencing http://localhost in prose text",
                  resolution: "1k",
                  // Foreign + reserved keys must be stripped cleanly
                  foreign_param: "drop",
                  duration: 8,
                  model: "other_model",
                  output_count: 9,
                  batch_size: 9,
                },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(filteredRes.status, "completed");
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].params, { resolution: "1k" });

      // Cross-parameter rule: seedance_2 last_frame without input_image fails BEFORE calling runModel
      const crossRuleFail = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_vid",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "seedance_2",
                config: {
                  prompt: "Missing start frame",
                  last_frame: "https://cdn.example.com/end.png",
                },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(crossRuleFail.status, "failed");
      assert.equal(crossRuleFail.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
      assert.equal(calls.length, 1, "runModel must not be called when validateModelInputs fails");
    });

    it("blocks SSRF URLs across single params, array params, and nested elements (kling_omni), prototype keys, inactive/unknown models, and missing output URL", async () => {
      const { engine, calls } = createModelHarness(async () => ({
        videos: [{ url: "https://provider.cdn/ok.mp4" }],
      }));

      const ssrfCases = [
        {
          label: "single URL loopback",
          model: "seedance_2",
          config: { prompt: "x", input_image: "http://127.0.0.1/secret.png" },
        },
        {
          label: "single URL AWS metadata",
          model: "seedance_2",
          config: { prompt: "x", input_image: "http://169.254.169.254/latest/meta-data/" },
        },
        {
          label: "single URL file scheme",
          model: "seedance_2",
          config: { prompt: "x", input_image: "file:///etc/passwd" },
        },
        {
          label: "single URL with credentials",
          model: "seedance_2",
          config: { prompt: "x", input_image: "https://user:pass@cdn.example.com/a.png" },
        },
        {
          label: "array URL param reference_images",
          model: "seedance_2",
          config: { prompt: "x", reference_images: ["https://cdn.example.com/ok.png", "http://127.0.0.1/bad.png"] },
        },
        {
          label: "array URL param images (genjutsu_motion_transfer)",
          model: "genjutsu_motion_transfer",
          config: { input_video: "https://cdn.example.com/v.mp4", images: ["http://169.254.169.254/meta"] },
        },
        {
          label: "nested structured param (elements on kling_omni) with loopback URL",
          model: "kling_omni",
          config: {
            prompt: "Hero scene",
            elements: [
              {
                frontal_image_url: "http://127.0.0.1/private.png",
                reference_image_urls: ["https://cdn.example.com/ok.png"],
              },
            ],
          },
        },
        {
          label: "nested structured param (elements on kling_omni) with file:// scheme in non-url key",
          model: "kling_omni",
          config: {
            prompt: "Hero scene",
            elements: [{ note: "file:///etc/passwd" }],
          },
        },
      ];

      for (const tc of ssrfCases) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_m", type: "models.run", typeVersion: 1, params: { model: tc.model, config: tc.config } }],
            connections: {},
          },
          input: {},
        });
        assert.equal(res.status, "failed", `${tc.label}: expected SSRF rejection`);
        assert.equal(res.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID", `${tc.label}: wrong error code`);
      }

      // Prototype-pollution keys at top-level and nested depths fail closed
      for (const badConfig of [
        JSON.parse('{"__proto__":{"polluted":true},"prompt":"hi"}'),
        { prompt: "hi", elements: [JSON.parse('{"__proto__":{"polluted":true}}')] },
        { prompt: "hi", constructor: { prototype: { polluted: true } } },
        { prompt: "hi", nested: { prototype: { polluted: true } } },
      ]) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_m", type: "models.run", typeVersion: 1, params: { model: "kling_omni", config: badConfig } }],
            connections: {},
          },
          input: {},
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
        assert.equal(({}).polluted, undefined);
      }

      // Unknown model fails closed with FLOW_MODEL_NOT_FOUND
      const unknownRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_m", type: "models.run", typeVersion: 1, params: { model: "does_not_exist_99", config: {} } },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(unknownRes.status, "failed");
      assert.equal(unknownRes.errorSummary.code, "FLOW_MODEL_NOT_FOUND");
      assert.equal(calls.length, 0);

      // Inactive model fails closed with FLOW_MODEL_INVALID
      const inactiveHarness = createTestFlowEngine({
        models: {
          getModelSchema: () => ({ id: "retired_vid", domain: "video", status: "deprecated", parameters: {} }),
          runModel: async () => ({ videos: [{ url: "https://cdn.example.com/never.mp4" }] }),
        },
      });
      const inactiveRes = await inactiveHarness.engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_m", type: "models.run", typeVersion: 1, params: { model: "retired_vid", config: {} } }],
          connections: {},
        },
        input: {},
      });
      assert.equal(inactiveRes.status, "failed");
      assert.equal(inactiveRes.errorSummary.code, "FLOW_MODEL_INVALID");

      // Missing media URL in provider response fails with FLOW_MODEL_OUTPUT_MISSING
      const emptyOutHarness = createModelHarness(async () => ({ videos: [] }));
      const missingOutRes = await emptyOutHarness.engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_m",
              type: "models.run",
              typeVersion: 1,
              params: { model: "seedance_2", config: { prompt: "empty result test" } },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(missingOutRes.status, "failed");
      assert.equal(missingOutRes.errorSummary.code, "FLOW_MODEL_OUTPUT_MISSING");
      assert.equal(missingOutRes.errorSummary.kind, "permanent");
    });

    it("enforces regressions for D1-D5: non-string exempt keys, nested prose colons & image_id, IPv6/IPv4 SSRF hardening, trimmed URL forwarding, soul_2 batch_size stripping, prompt caps, depth, and param shapes", async () => {
      const { engine, calls } = createModelHarness(async (req) => {
        if (req.modelId === "gemini_3_1_flash_lite") {
          return { content: "LLM reply ok", durationMs: 42 };
        }
        if (req.modelId === "kling_omni" || req.modelId === "seedance_2") {
          return { videos: [{ url: "https://provider.cdn/vid.mp4" }], durationMs: 321 };
        }
        return { images: [{ url: "https://provider.cdn/img.png" }], durationMs: 123 };
      });

      // D1: Non-string exempt text keys (object/array/number in prompt, negative_prompt, system_prompt) MUST be rejected before validation/runModel
      for (const badExempt of [
        { model: "z_image_turbo", config: { prompt: { image_url: "http://127.0.0.1/x" } } },
        { model: "z_image_turbo", config: { prompt: ["file:///etc/passwd"] } },
        { model: "z_image_turbo", config: { prompt: ["a".repeat(20_000)] } },
        { model: "z_image_turbo", config: { prompt: 123 } },
        { model: "gemini_3_1_flash_lite", config: { prompt: "hi", system_prompt: { bad: "http://127.0.0.1/x" } } },
      ]) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_m", type: "models.run", typeVersion: 1, params: badExempt }],
            connections: {},
          },
          input: {},
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
      }
      assert.equal(calls.length, 0);

      // D2: Nested prose with colons in LLM messages & kling_omni elements (plus image_id key) MUST succeed
      const llmMsgsRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_llm",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "gemini_3_1_flash_lite",
                config: {
                  messages: [
                    { role: "user", content: "Summary: hi there" },
                    { role: "user", content: "Q: what is 2+2" },
                    { role: "user", parts: [{ text: "Note: x" }] },
                    { role: "user", content: "Data: revenue up 5%" },
                    { role: "user", content: "File: report.pdf" },
                    { role: "user", content: "About: our brand" },
                  ],
                },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(llmMsgsRes.status, "completed");
      assert.deepEqual(llmMsgsRes.finalOutput.n_llm, { result: "LLM reply ok", status: "completed" });

      const klingElementsRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_kling",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "kling_omni",
                config: {
                  prompt: "Hero walks in",
                  elements: [
                    {
                      name: "Hero: tall man",
                      image_id: "abc123",
                      frontal_image_url: "  https://cdn.example.com/hero.png  ",
                    },
                  ],
                },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(klingElementsRes.status, "completed");
      // D4: Trimmed nested URL forwarded cleanly
      assert.equal(
        calls.at(-1).params.elements[0].frontal_image_url,
        "https://cdn.example.com/hero.png"
      );

      // D2 security check: javascript:/data:/file:/http://localhost inside nested messages still rejected!
      for (const badNested of [
        { role: "user", content: "javascript:alert(1)" },
        { role: "user", content: "data:image/png;base64,AAA" },
        { role: "user", content: "file:/etc/passwd" },
        { role: "user", content: "http://127.0.0.1/secret" },
        { role: "user", content: "//127.0.0.1/secret" },
      ]) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_llm",
                type: "models.run",
                typeVersion: 1,
                params: { model: "gemini_3_1_flash_lite", config: { messages: [badNested] } },
              },
            ],
            connections: {},
          },
          input: {},
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
      }

      // D3: IPv6 IPv4-compatible / NAT64 / IPv4-translated / multicast & IPv4 reserved ranges blocked
      for (const badUrl of [
        "http://[::127.0.0.1]/a.png",
        "http://[::7f00:1]/a.png",
        "http://[64:ff9b::7f00:1]/a.png",
        "http://[64:ff9b:1::7f00:1]/a.png",
        "http://[::ffff:0:7f00:1]/a.png",
        "http://[ff02::1]/a.png",
        "http://224.0.0.1/a.png",
        "http://240.0.0.1/a.png",
        "http://255.255.255.255/a.png",
        "http://198.18.0.1/a.png",
        "http://198.19.255.254/a.png",
        "http://192.0.0.1/a.png",
      ]) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_v",
                type: "models.run",
                typeVersion: 1,
                params: { model: "seedance_2", config: { prompt: "x", input_image: badUrl } },
              },
            ],
            connections: {},
          },
          input: {},
        });
        assert.equal(res.status, "failed", `Expected SSRF block for ${badUrl}`);
        assert.equal(res.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
      }

      // D4: Top-level single and array URLs are trimmed before forwarding
      const trimRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_trim",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "seedance_2",
                config: {
                  prompt: "trim check",
                  input_image: "  https://cdn.example.com/start.png  ",
                  reference_images: ["  https://cdn.example.com/ref.png  "],
                },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(trimRes.status, "completed");
      assert.equal(calls.at(-1).params.input_image, "https://cdn.example.com/start.png");
      assert.deepEqual(calls.at(-1).params.reference_images, ["https://cdn.example.com/ref.png"]);

      // D5: soul_2 batch_size is intentionally stripped by reserved keys (single result DTO)
      const soulRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_soul",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "soul_2",
                config: { prompt: "Editorial fashion portrait", aspect_ratio: "9:16", batch_size: 4 },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(soulRes.status, "completed");
      assert.equal("batch_size" in calls.at(-1).params, false);
      assert.equal(calls.at(-1).params.aspect_ratio, "9:16");

      // Prompt byte cap: non-LLM 16384 B OK, 16385 B rejected; LLM 20 KB NOT capped
      const exactCapRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_ok",
              type: "models.run",
              typeVersion: 1,
              params: { model: "z_image_turbo", config: { prompt: "a".repeat(16_384) } },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(exactCapRes.status, "completed");

      const overCapRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_over",
              type: "models.run",
              typeVersion: 1,
              params: { model: "z_image_turbo", config: { prompt: "a".repeat(16_385) } },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(overCapRes.status, "failed");
      assert.equal(overCapRes.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");

      const llmLongRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_llm_long",
              type: "models.run",
              typeVersion: 1,
              params: { model: "gemini_3_1_flash_lite", config: { prompt: "a".repeat(20_480) } },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(llmLongRes.status, "completed");

      // Config depth > 20, blank/whitespace model, non-object config, and null/object in URL param
      let deepObj = { leaf: "x" };
      for (let i = 0; i < 21; i += 1) deepObj = { a: deepObj };
      const deepRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_deep",
              type: "models.run",
              typeVersion: 1,
              params: { model: "kling_omni", config: { prompt: "hi", elements: [deepObj] } },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(deepRes.status, "failed");
      assert.equal(deepRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      for (const badParams of [
        { model: "   ", config: {} },
        { model: "z_image_turbo", config: [1, 2] },
        { model: "z_image_turbo", config: null },
        { model: "z_image_turbo", config: "not-an-object" },
      ]) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_bad", type: "models.run", typeVersion: 1, params: badParams }],
            connections: {},
          },
          input: {},
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }

      for (const badUrlVal of [{ url: "https://cdn.example.com/a.png" }, 123, "http://[2002:7f00:1::1]/a.png", "http://[2001::1]/a.png", "http://[2001:0:4136:e378::1]/a.png"]) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_bad_url",
                type: "models.run",
                typeVersion: 1,
                params: { model: "seedance_2", config: { prompt: "hi", input_image: badUrlVal } },
              },
            ],
            connections: {},
          },
          input: {},
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
      }

      // H5: null optional URL slot succeeds (omitted cleanly), while null required URL slot fails FLOW_MODEL_PARAMS_INVALID
      const optNullRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_opt_null",
              type: "models.run",
              typeVersion: 1,
              params: { model: "seedance_2", config: { prompt: "hi", input_image: null } },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(optNullRes.status, "completed");
      assert.equal(calls.at(-1).params.input_image, undefined);

      const reqNullRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_req_null",
              type: "models.run",
              typeVersion: 1,
              params: { model: "magnific_precision_upscaler_v2", config: { input_image: null } },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(reqNullRes.status, "failed");
      assert.equal(reqNullRes.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");

      // H5 end-to-end: workspace.resolve_media({ slots: { input_image: null } }) -> models.run(seedance_2)
      const resolveNullRes = await engine.runFlow({
        userId: "u-h5",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_resolve",
              type: "workspace.resolve_media",
              typeVersion: 1,
              params: { slots: { input_image: null } },
            },
            {
              id: "n_run",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "seedance_2",
                config: {
                  prompt: "A futuristic train at sunrise",
                  input_image: '{{ $node["n_resolve"].json.slots.input_image }}',
                },
              },
            },
          ],
          connections: {
            n_resolve: { main: [[{ node: "n_run", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(resolveNullRes.status, "completed");
      assert.equal(calls.at(-1).params.input_image, undefined);
    });
  });

  describe("5. End-to-end composition: core.prepare_prompt@1 -> models.run@1 (seedance_2) -> workspace.save_media@1", () => {
    it("composes prompt preparation, seedance_2 video generation, and workspace saving seamlessly", async () => {
      const { engine, calls, workspace } = createModelHarness(async () => ({
        videos: [{ url: "https://provider.cdn/generated/final-clip.mp4" }],
        durationMs: 1500,
      }));

      const res = await engine.runFlow({
        userId: "u-e2e",
        allowSystemNodes: true,
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_prep",
              type: "core.prepare_prompt",
              typeVersion: 1,
              params: {
                prompt: "<character:c1> walking through rainy neon street",
                characters: [
                  {
                    id: "c1",
                    name: "Kael",
                    description: "cyberpunk detective",
                    media: ["https://cdn.example.com/kael-ref.png"],
                  },
                ],
              },
            },
            {
              id: "n_run",
              type: "models.run",
              typeVersion: 1,
              params: {
                model: "seedance_2",
                config: {
                  prompt: "{{ $json.prompt }}",
                  reference_images: "{{ $json.images }}",
                  duration: 5,
                  resolution: "720p",
                  generate_audio: true,
                },
              },
            },
            {
              id: "n_save",
              type: "workspace.save_media",
              typeVersion: 1,
              params: {
                url: "{{ $json.result }}",
                projectId: "{{ $trigger.projectId }}",
              },
            },
          ],
          connections: {
            n_prep: { main: [[{ node: "n_run", type: "main", index: 0 }]] },
            n_run: { main: [[{ node: "n_save", type: "main", index: 0 }]] },
          },
        },
        input: { projectId: "proj-e2e" },
      });

      assert.equal(res.status, "completed");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].modelId, "seedance_2");
      assert.ok(calls[0].prompt.includes("@Kael walking through rainy neon street"));
      assert.deepEqual(calls[0].params.reference_images, ["https://cdn.example.com/kael-ref.png"]);
      assert.equal(workspace.calls.length, 1);
      assert.equal(workspace.calls[0].url, "https://provider.cdn/generated/final-clip.mp4");
      assert.equal(workspace.calls[0].projectId, "proj-e2e");
      assert.equal(res.finalOutput.n_save.status, "completed");
    });
  });
});
