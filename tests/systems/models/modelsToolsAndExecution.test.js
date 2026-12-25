/**
 * Public tools & execution boundary tests for System 2: Models Management (#models/tools).
 * Exercises real provider execution paths (Google, Runway, fal, Higgsfield, LTX) strictly
 * through #models/tools using test-mode boundary injection (sdkClient / runtimeExecutor /
 * providerExecutor / fetchFn / sleeper) with zero live network calls.
 * Strictly obeys ADR-0020 / Rule R20: zero internal/ imports, zero fs reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as modelsTools from "#models/tools";
import {
  getCatalog,
  getModelConfig,
  getModelSchema,
  validateModelInputs,
  calculateCost,
  runModel,
  ModelsValidationError,
  ModelsNotFoundError,
} from "#models/tools";
import { runWithContext, baseLogger } from "#shared";
import {
  NotEnoughCreditsError,
  AuthenticationError,
  ValidationError as HfValidationError,
} from "@higgsfield/client/v2";
import { TaskFailedError, TaskTimedOutError } from "@runwayml/sdk";

describe("System 2: Models Public Tools & Execution (#models/tools)", () => {
  describe("1. Sealed Export Surface & Wallet Isolation", () => {
    it("exports ONLY the exact 12 sealed public functions and canonical error classes (unified runModel, zero executeLLM/executeGeneration)", () => {
      const expectedExports = [
        "getCatalog",
        "getModelConfig",
        "getModelSchema",
        "validateModelInputs",
        "calculateCost",
        "runModel",
        "reloadRegistry",
        "ModelsError",
        "ModelsValidationError",
        "ModelsNotFoundError",
        "ModelsConfigurationError",
        "ModelsProviderError",
      ];

      assert.deepStrictEqual(Object.keys(modelsTools).sort(), [...expectedExports].sort());
    });

    it("does NOT expose internal modules, legacy services, binding resolvers, or wallet APIs", () => {
      const forbiddenNames = [
        "modelRunner",
        "parameterMapper",
        "schemaValidator",
        "runtimeExecutor",
        "providerRuntimeRegistry",
        "credentialResolver",
        "pricingEngine",
        "modelRegistry",
        "bindingRegistry",
        "circuitBreakerRegistry",
        "resolveBinding",
        "getBindings",
        "getDefaultBinding",
        "resolveOperation",
        "getSchema",
        "validateInput",
        "estimatePrice",
        "calculateOperationCost",
        "run",
        "executeGeneration",
        "executeLLM",
        "LLMService",
        "PromptService",
        "PricingService",
        "llmService",
        "promptService",
        "initRegistry",
        "getRegistryStats",
        "ALLOWED_INTERNAL_REASONS",
        "BillingContextMissingError",
        "InsufficientCreditsError",
        "ReservationExpiredError",
        "ModelsSystemError",
        "ValidationError",
        "ConfigIntegrityError",
        "default",
      ];

      for (const name of forbiddenNames) {
        assert.strictEqual(modelsTools[name], undefined, `Forbidden export "${name}" leaked on #models/tools`);
      }

      const walletTerms = ["hold", "commit", "release", "reserve", "wallet", "ledger", "balance", "deduct"];
      for (const exp of Object.keys(modelsTools)) {
        for (const term of walletTerms) {
          assert.equal(exp.toLowerCase().includes(term), false, `Export "${exp}" violates wallet isolation ("${term}")`);
        }
      }
    });
  });

  describe("2. Alias Resolution, Input Validation & Eligibility Guards", () => {
    it("getModelConfig returns full dict, single config, resolves aliases, and throws 404 for unknown keys", () => {
      const full = getModelConfig();
      assert.ok(full && Array.isArray(full.models) && full.models.length > 0);

      const aliasPairs = [
        ["gpt-image-2", "gpt_image_2"],
        ["gen4.5", "runway_gen4_5"],
        ["aleph2", "runway_aleph_2"],
        ["veo3.1", "veo_3_1"],
        ["seedream5.5", "seedream_5_5"],
        ["kling3.0_4k", "kling_3_0_4k"],
        ["runway_image_upscale", "magnific_precision_upscaler_v2"],
        ["cinema-studio-4", "cinema_studio_4"],
        ["gunjitsu_motion_transfer", "genjutsu_motion_transfer"],
        ["genjutsu-object-swap", "genjutsu_object_swap"],
        ["genjutsu-restyle", "genjutsu_restyle"],
        ["soul-v2", "soul_2"],
        ["wan-3.0-prime", "wan_3_0_prime"],
        ["bria-rmbg-2.0", "bria_remove_background_2_0"],
        ["birefnet_v2", "birefnet_v2_remove_background"],
        ["ben2", "ben_v2_remove_background"],
        ["topaz_upscale_image", "topaz_upscale_image_precision"],
        ["topaz_wonder", "topaz_upscale_image_generative"],
        ["topaz_bloom_2", "topaz_upscale_image_creative"],
        ["topaz_upscale_video", "topaz_upscale_video_precision"],
        ["topaz_starlight", "topaz_upscale_video_generative"],
        ["topaz_astra_2", "topaz_upscale_video_creative"],
      ];

      for (const [alias, canonical] of aliasPairs) {
        const cfg = getModelConfig(alias);
        assert.strictEqual(cfg.key, canonical, `Alias "${alias}" must resolve to "${canonical}"`);
        assert.ok(cfg.displayName);
        assert.ok(cfg.category);
      }

      assert.throws(
        () => getModelConfig("completely_nonexistent_model_xyz"),
        (err) => err instanceof ModelsNotFoundError && err.statusCode === 404
      );
    });

    it("validateModelInputs validates enums, unknown/provider params, framework key exemptions, numeric/array bounds, and conditional rules", () => {
      const valid = validateModelInputs("nanobana_pro", {
        prompt: "Cyberpunk Tunis",
        aspect_ratio: "16:9",
        resolution: "2k",
        asset_id: "asset-uuid-1",
        assetId: "asset-uuid-1",
        workflow_id: "wf-uuid-1",
        workflowId: "wf-uuid-1",
      });
      assert.strictEqual(valid.prompt, "Cyberpunk Tunis");
      assert.strictEqual(valid.aspect_ratio, "16:9");
      assert.strictEqual(valid.resolution, "2k");
      assert.strictEqual(valid.asset_id, undefined);
      assert.strictEqual(valid.assetId, undefined);

      // Missing required prompt & invalid enum boundaries
      assert.throws(
        () => validateModelInputs("nanobana_pro", {}),
        (err) => err.name === "ValidationError"
      );
      assert.throws(
        () => validateModelInputs("nanobana_pro", { prompt: "test", resolution: "8k" }),
        (err) => err.code === "INVALID_ENUM_VALUE"
      );
      assert.throws(
        () => validateModelInputs("nanobana_pro", { prompt: "test", aspect_ratio: "100:1" }),
        (err) => err.code === "INVALID_ENUM_VALUE"
      );
      assert.throws(
        () => validateModelInputs("nanobana_pro", { prompt: "test", imageSize: "medium" }),
        (err) => err.code === "UNKNOWN_PARAMETER"
      );

      // gpt_image_2 enum and unknown seed rejection
      for (const q of ["low", "medium", "high"]) {
        assert.strictEqual(validateModelInputs("gpt_image_2", { prompt: "test", quality: q }).quality, q);
      }
      assert.throws(
        () => validateModelInputs("gpt_image_2", { prompt: "test", quality: "hd" }),
        (err) => err.code === "INVALID_ENUM_VALUE"
      );
      assert.throws(
        () => validateModelInputs("gpt_image_2", { prompt: "test", seed: 12345 }),
        (err) => err.code === "UNKNOWN_PARAMETER"
      );

      // seedance_2_5 unknown prop & topaz scale_factor boundary
      assert.throws(
        () => validateModelInputs("seedance_2_5", { prompt: "test", unknown_random_prop: "invalid" }),
        (err) => err.code === "UNKNOWN_PARAMETER"
      );
      assert.throws(
        () => validateModelInputs("topaz_upscale_image_precision", { input_image: "https://cdn.example.com/a.jpg", scale_factor: 8 }),
        (err) => err.code === "INVALID_ENUM_VALUE"
      );

      // Conditional rule end-to-end: last_frame requires input_image on kling_3_0_pro
      assert.throws(
        () =>
          validateModelInputs("kling_3_0_pro", {
            prompt: "Morph to sunset",
            last_frame: "https://cdn.example.com/end.png",
          }),
        (err) => err.name === "ValidationError" && /input_image/.test(err.message)
      );
      const validFrames = validateModelInputs("kling_3_0_pro", {
        prompt: "Morph to sunset",
        input_image: "https://cdn.example.com/start.png",
        last_frame: "https://cdn.example.com/end.png",
      });
      assert.strictEqual(validFrames.input_image, "https://cdn.example.com/start.png");
      assert.strictEqual(validFrames.last_frame, "https://cdn.example.com/end.png");

      // Numeric coercion & bounds on cinema_studio_4 / runway_act_two
      const cinema = validateModelInputs("cinema_studio_4", {
        prompt: "Wide shot",
        images: ["https://cdn.example.com/hero.jpg"],
      });
      assert.deepStrictEqual(cinema.images, ["https://cdn.example.com/hero.jpg"]);
      assert.throws(
        () => validateModelInputs("cinema_studio_4", { prompt: "Wide shot", images: "not-an-array" }),
        (err) => /array/i.test(err.message)
      );
      assert.throws(
        () =>
          validateModelInputs("runway_act_two", {
            input_image: "https://cdn.example.com/char.png",
            reference_video: "https://cdn.example.com/perf.mp4",
            expression_intensity: "not-a-number",
          }),
        (err) => /finite number/i.test(err.message)
      );
    });

    it("validateModelInputs enforces allowSystemOnly, allowedTasks, and allowedDomains eligibility options", () => {
      assert.throws(
        () => validateModelInputs("gemini_2_0_flash", { prompt: "hello" }, { allowSystemOnly: false }),
        (err) => err instanceof ModelsNotFoundError && err.statusCode === 404
      );

      for (const crossTaskModel of ["topaz_upscale_video_creative", "cinema_studio_4"]) {
        assert.throws(
          () =>
            validateModelInputs(
              crossTaskModel,
              { prompt: "cinematic shot", input_video: "https://cdn.example.com/v.mp4" },
              { allowedTasks: ["video_generation"] }
            ),
          (err) => err instanceof ModelsValidationError && err.code === "MODEL_TASK_MISMATCH"
        );
      }

      const okVideo = validateModelInputs(
        "kling_3_0_pro",
        { prompt: "Ocean waves at sunrise", duration: 5 },
        { allowSystemOnly: false, allowInactive: false, allowedTasks: ["video_generation"] }
      );
      assert.strictEqual(okVideo.prompt, "Ocean waves at sunrise");

      assert.throws(
        () => validateModelInputs("kling_3_0_pro", { prompt: "Ocean waves" }, { allowedDomains: ["image"] }),
        (err) => err instanceof ModelsValidationError && err.code === "MODEL_DOMAIN_MISMATCH"
      );
    });
  });

  describe("3. Deterministic Retail Pricing & Wallet Separation", () => {
    it("calculateCost returns deterministic retail credits and hides planIdentity on returnQuote", () => {
      const input = { prompt: "Cyberpunk Tunis", aspect_ratio: "16:9", resolution: "2k" };
      const c1 = calculateCost("nanobana_pro", input);
      const c2 = calculateCost("nanobana_pro", input);
      assert.strictEqual(typeof c1, "number");
      assert.ok(c1 > 0);
      assert.strictEqual(c1, c2);

      const quote = calculateCost("nano_banana_2_1", { prompt: "Test", resolution: "1k" }, { returnQuote: true });
      assert.strictEqual(quote.credits, 10);
      assert.strictEqual(quote.modelId, "nano_banana_2_1");
      assert.strictEqual(quote.configVersion, "1.0.0");
      assert.strictEqual(quote.planIdentity, undefined);

      // Exact pricing tier checks
      assert.strictEqual(calculateCost("nano_banana_2_1", { prompt: "t", resolution: "2k" }), 18);
      assert.strictEqual(calculateCost("nano_banana_2_1", { prompt: "t", resolution: "4k" }), 28);
      assert.strictEqual(calculateCost("bria_remove_background_2_0", { input_image: "https://cdn.example.com/a.png" }), 3);
      assert.strictEqual(calculateCost("birefnet_v2_remove_background", { input_image: "https://cdn.example.com/a.png" }), 2);
      assert.strictEqual(calculateCost("ben_v2_remove_background", { input_image: "https://cdn.example.com/a.png" }), 3);
      assert.strictEqual(calculateCost("topaz_upscale_image_precision", { input_image: "https://cdn.example.com/a.jpg", scale_factor: 1 }), 4);
      assert.strictEqual(calculateCost("topaz_upscale_image_precision", { input_image: "https://cdn.example.com/a.jpg", scale_factor: 2 }), 6);
      assert.strictEqual(calculateCost("topaz_upscale_image_precision", { input_image: "https://cdn.example.com/a.jpg", scale_factor: 4 }), 12);
      assert.strictEqual(calculateCost("topaz_upscale_image_generative", { input_image: "https://cdn.example.com/a.jpg", scale_factor: 2 }), 10);
      assert.strictEqual(calculateCost("topaz_upscale_image_creative", { input_image: "https://cdn.example.com/a.png", scale_factor: 4 }), 18);
      assert.strictEqual(calculateCost("topaz_upscale_video_precision", { input_video: "https://cdn.example.com/c.mp4", scale_factor: 1 }), 15);
      assert.strictEqual(calculateCost("topaz_upscale_video_precision", { input_video: "https://cdn.example.com/c.mp4", scale_factor: 2 }), 25);
      assert.strictEqual(calculateCost("topaz_upscale_video_precision", { input_video: "https://cdn.example.com/c.mp4", scale_factor: 4 }), 45);
      assert.strictEqual(calculateCost("topaz_upscale_video_generative", { input_video: "https://cdn.example.com/c.mp4", scale_factor: 2 }), 40);
      assert.strictEqual(calculateCost("topaz_upscale_video_creative", { input_video: "https://cdn.example.com/c.mp4", scale_factor: 4 }), 70);
    });

    it("LTX video models support aspect_ratio 16:9 / 9:16 in schema and pricing", () => {
      for (const mId of ["ltx_2_3_pro", "ltx_2_3_fast", "ltx_2_5_pro", "ltx_2_5_fast"]) {
        const schema = getModelSchema(mId);
        assert.deepStrictEqual(schema.parameters.aspect_ratio.values, ["16:9", "9:16"]);
        assert.strictEqual(schema.parameters.aspect_ratio.default, "16:9");

        const cost169 = calculateCost(mId, { prompt: "Scenic shot", duration: 8, resolution: "1080p", aspect_ratio: "16:9" });
        const cost916 = calculateCost(mId, { prompt: "Vertical shot", duration: 8, resolution: "720p", aspect_ratio: "9:16" });
        assert.ok(typeof cost169 === "number" && cost169 > 0);
        assert.ok(typeof cost916 === "number" && cost916 > 0);
      }
    });
  });

  describe("4. runModel Guards, Output Contract & Result Scrubbing", () => {
    it("requires modelId (400) and userId (unless noCharge), rejects unknown provider params, and ignores provider knob overrides", async () => {
      await assert.rejects(
        () => runModel({ prompt: "hello" }),
        (err) => err instanceof ModelsValidationError && err.statusCode === 400
      );

      const firstModel = getCatalog()[0].id;
      await assert.rejects(
        () => runModel({ modelId: firstModel, prompt: "test prompt" }),
        (err) => err.name === "MissingUserIdError" || /userId is required/i.test(err.message)
      );

      await assert.rejects(
        () => runModel({ modelId: "nanobana_pro", prompt: "test", params: { imageSize: "medium" }, userId: "u-1" }),
        (err) => err.code === "UNKNOWN_PARAMETER"
      );

      // Provider knob overrides in options must be ignored (nano_banana_2_1 routes to fal shape with image_urls / subscribe)
      const calls = [];
      const res = await runModel({
        modelId: "nano_banana_2_1",
        prompt: "Override attempt",
        params: { resolution: "1k" },
        userId: "u-override",
        provider: "google",
        providerId: "google",
        bindingId: "nano_banana_2_1.google",
        forceProvider: "google",
        sdkClient: {
          subscribe: async (endpointId, opts) => {
            calls.push({ endpointId, opts });
            return { data: { images: [{ url: "https://v3.fal.media/files/sealed.png" }] }, secretDebug: "raw-leak" };
          },
        },
      });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].endpointId, "fal-ai/nano-banana-2");
      assert.strictEqual(res.status, "success");
      assert.strictEqual(res._internal, undefined);
      assert.strictEqual(res.data?.raw, undefined);
      assert.strictEqual(res.metadata?.planIdentity, undefined);
      assert.strictEqual(res.metadata?.routeId, undefined);
    });

    it("throws OutputContractViolationError on empty output and ConfigIntegrityError on mutated planIdentity", async () => {
      await assert.rejects(
        () =>
          runModel({
            modelId: "nano_banana_2_1",
            prompt: "Empty output test",
            userId: "u-empty",
            sdkRunner: async () => ({ output: [] }),
          }),
        (err) => err.name === "OutputContractViolationError"
      );

      await assert.rejects(
        () =>
          runModel({
            modelId: "seedance_2_5",
            prompt: "Plan tamper test",
            params: { duration: 5 },
            userId: "u-plan-tamper",
            planIdentity: "seedance_2_5:runway:image_to_video:9.9.9",
            sdkRunner: async () => ({ output: ["https://cdn.example.com/out.mp4"] }),
          }),
        (err) => err.name === "ConfigIntegrityError" && /mismatch/i.test(err.message)
      );
    });
  });

  describe("5. Real Provider Execution Paths via #models/tools (Zero Live Network)", () => {
    it("Runway SDK runner: payload mapping across T2I, I2V (first+last), T2V vs I2V, upscale, Act-Two, V2V, and error classification", async () => {
      const calls = [];
      const makeWaitable = (outputUrls, credits = 10) => {
        const p = Promise.resolve({ id: "rw-task-1", estimatedCost: { credits } });
        p.waitForTaskOutput = async () => ({
          id: "rw-task-1",
          status: "SUCCEEDED",
          output: outputUrls,
          cost: { credits },
          createdAt: "2026-11-26T00:00:00Z",
        });
        return p;
      };

      const fakeSdkClient = {
        textToImage: {
          create: (body) => {
            calls.push({ method: "textToImage", body });
            return makeWaitable(["https://cdn.runwayml.com/img.png"], 8);
          },
        },
        textToVideo: {
          create: (body) => {
            calls.push({ method: "textToVideo", body });
            return makeWaitable(["https://cdn.runwayml.com/t2v.mp4"], 40);
          },
        },
        imageToVideo: {
          create: (body) => {
            calls.push({ method: "imageToVideo", body });
            return makeWaitable(["https://cdn.runwayml.com/i2v.mp4"], 60);
          },
        },
        videoToVideo: {
          create: (body) => {
            calls.push({ method: "videoToVideo", body });
            return makeWaitable(["https://cdn.runwayml.com/v2v.mp4"], 50);
          },
        },
        imageUpscale: {
          create: (body) => {
            calls.push({ method: "imageUpscale", body });
            return makeWaitable(["https://cdn.runwayml.com/up.png"], 6);
          },
        },
        characterPerformance: {
          create: (body) => {
            calls.push({ method: "characterPerformance", body });
            return makeWaitable(["https://cdn.runwayml.com/act.mp4"], 25);
          },
        },
      };

      // 1. runway_gen4_image (textToImage + referenceImages + 1920:1080)
      const imgRes = await runModel({
        modelId: "runway_gen4_image",
        prompt: "Editorial portrait",
        params: { aspect_ratio: "16:9", resolution: "1080p", input_image: "https://cdn.example.com/ref1.png" },
        userId: "u-rw",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(imgRes.images[0].url, "https://cdn.runwayml.com/img.png");
      assert.deepStrictEqual(calls[0], {
        method: "textToImage",
        body: {
          model: "gen4_image",
          promptText: "Editorial portrait",
          ratio: "1920:1080",
          referenceImages: [{ uri: "https://cdn.example.com/ref1.png" }],
        },
      });

      // 2. veo_3_1 (imageToVideo with first + last frame)
      const veoRes = await runModel({
        modelId: "veo_3_1",
        prompt: "Smooth transition",
        params: {
          input_image: "https://cdn.example.com/first.png",
          last_frame: "https://cdn.example.com/last.png",
          duration: 6,
          resolution: "1080p",
          aspect_ratio: "16:9",
          generate_audio: true,
        },
        userId: "u-rw",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(veoRes.videos[0].url, "https://cdn.runwayml.com/i2v.mp4");
      assert.deepStrictEqual(calls[1], {
        method: "imageToVideo",
        body: {
          model: "veo3.1",
          promptText: "Smooth transition",
          promptImage: [
            { uri: "https://cdn.example.com/first.png", position: "first" },
            { uri: "https://cdn.example.com/last.png", position: "last" },
          ],
          duration: 6,
          audio: true,
          ratio: "1920:1080",
        },
      });

      // 3. seedance_2_5 dynamic T2V vs I2V routing
      await runModel({
        modelId: "seedance_2_5",
        prompt: "neon glide",
        params: { duration: 5, generate_audio: true },
        userId: "u-rw",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(calls[2].method, "textToVideo");
      assert.strictEqual(calls[2].body.promptText, "neon glide");
      assert.strictEqual(calls[2].body.audio, true);

      await runModel({
        modelId: "seedance_2_5",
        prompt: "head turn",
        params: { input_image: "https://cdn.example.com/s.png", last_frame: "https://cdn.example.com/e.png", duration: 5 },
        userId: "u-rw",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(calls[3].method, "imageToVideo");
      assert.deepStrictEqual(calls[3].body.promptImage, [
        { uri: "https://cdn.example.com/s.png", position: "first" },
        { uri: "https://cdn.example.com/e.png", position: "last" },
      ]);

      // 4. magnific_precision_upscaler_v2 (imageUpscale)
      const upRes = await runModel({
        modelId: "magnific_precision_upscaler_v2",
        params: { input_image: "https://cdn.example.com/low.png", scale_factor: 4, flavor: "photo" },
        userId: "u-rw",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(upRes.images[0].url, "https://cdn.runwayml.com/up.png");
      assert.deepStrictEqual(calls[4], {
        method: "imageUpscale",
        body: {
          model: "magnific_precision_upscaler_v2",
          imageUri: "https://cdn.example.com/low.png",
          scaleFactor: 4,
          flavor: "photo",
        },
      });

      // 5. runway_act_two (characterPerformance)
      const actRes = await runModel({
        modelId: "runway_act_two",
        params: {
          input_image: "https://cdn.example.com/char.png",
          reference_video: "https://cdn.example.com/perf.mp4",
          aspect_ratio: "16:9",
          body_control: true,
          expression_intensity: 4,
        },
        userId: "u-rw",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(actRes.videos[0].url, "https://cdn.runwayml.com/act.mp4");
      assert.deepStrictEqual(calls[5], {
        method: "characterPerformance",
        body: {
          model: "act_two",
          character: { type: "image", uri: "https://cdn.example.com/char.png" },
          reference: { type: "video", uri: "https://cdn.example.com/perf.mp4" },
          bodyControl: true,
          expressionIntensity: 4,
          ratio: "1280:720",
        },
      });

      // 6. gpt_image_2 (quality preserved) & kling_4 V2V & kling_3_0_4k ratio
      await runModel({
        modelId: "gpt_image_2",
        prompt: "party hat",
        params: { input_image: "https://cdn.example.com/cat.png", resolution: "2k", quality: "high" },
        userId: "u-rw",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(calls[6].method, "textToImage");
      assert.strictEqual(calls[6].body.quality, "high");

      await runModel({
        modelId: "kling_4",
        prompt: "anime style",
        params: { input_video: "https://cdn.example.com/clip.mp4" },
        userId: "u-rw",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(calls[7].method, "videoToVideo");

      await runModel({
        modelId: "kling_3_0_4k",
        prompt: "4k vista",
        params: { aspect_ratio: "16:9", resolution: "4k", duration: 5 },
        userId: "u-rw",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(calls[8].body.ratio, "3840:2160");

      // Error classification: TaskFailedError (terminal, non-retryable), TaskTimedOutError (504), immediate 400 quota
      await assert.rejects(
        () =>
          runModel({
            modelId: "runway_gen4_5",
            prompt: "fail",
            params: { duration: 5 },
            userId: "u-rw-err",
            sdkClient: {
              textToVideo: {
                create: () => {
                  const p = Promise.resolve({ id: "rw-fail" });
                  p.waitForTaskOutput = async () => {
                    throw new TaskFailedError({
                      id: "rw-fail",
                      status: "FAILED",
                      failure: "Content moderation blocked output",
                      cost: { credits: 0 },
                      createdAt: "2026-11-26T00:00:00Z",
                    });
                  };
                  return p;
                },
              },
            },
          }),
        (err) => err.code === "PROVIDER_JOB_FAILED" && err.terminal === true && err.retryable === false
      );

      await assert.rejects(
        () =>
          runModel({
            modelId: "runway_gen4_5",
            prompt: "timeout",
            params: { duration: 5 },
            userId: "u-rw-err",
            sdkClient: {
              textToVideo: {
                create: () => {
                  const p = Promise.resolve({ id: "rw-to" });
                  p.waitForTaskOutput = async () => {
                    throw new TaskTimedOutError({
                      id: "rw-to",
                      status: "RUNNING",
                      progress: 0.5,
                      createdAt: "2026-11-26T00:00:00Z",
                      estimatedCost: { credits: 60 },
                    });
                  };
                  return p;
                },
              },
            },
          }),
        (err) => err.code === "PROVIDER_TIMEOUT" && err.statusCode === 504 && err.retryable === true
      );

      await assert.rejects(
        () =>
          runModel({
            modelId: "gpt_image_2_5_flare",
            prompt: "no credits",
            userId: "u-rw-err",
            sdkClient: {
              textToImage: {
                create: () => {
                  const p = Promise.reject(
                    Object.assign(new Error('400 {"error":"You do not have enough credits to run this task."}'), { status: 400 })
                  );
                  p.waitForTaskOutput = async () => p;
                  return p;
                },
              },
            },
          }),
        (err) => err.code === "PROVIDER_QUOTA_EXCEEDED" && err.retryable === false
      );
    });

    it("fal.ai SDK runner: payload mapping, coercion, output normalization, and error classification", async () => {
      const calls = [];
      const makeFalClient = (data) => ({
        subscribe: async (endpointId, opts) => {
          calls.push({ endpointId, opts });
          return { data, requestId: `fal-req-${calls.length}` };
        },
      });

      // 1. remove_background image output normalization
      const rmbg = await runModel({
        modelId: "bria_remove_background_2_0",
        params: { input_image: "https://cdn.example.com/subject.png" },
        userId: "u-fal",
        sdkClient: makeFalClient({
          image: { url: "https://v3.fal.media/files/cutout.png", width: 1024, height: 1024, content_type: "image/png" },
        }),
      });
      assert.strictEqual(calls[0].endpointId, "fal-ai/bria/background/remove");
      assert.deepStrictEqual(calls[0].opts.input, { image_url: "https://cdn.example.com/subject.png" });
      assert.strictEqual(rmbg.data.url, "https://v3.fal.media/files/cutout.png");
      assert.strictEqual(rmbg.images[0].width, 1024);

      // 2. Topaz video precision upscale (video output + H264_output + numeric coercion)
      const vid = await runModel({
        modelId: "topaz_upscale_video_precision",
        params: { input_video: "https://cdn.example.com/clip.mp4", scale_factor: "2", target_fps: "60" },
        userId: "u-fal",
        sdkClient: makeFalClient({
          video: { url: "https://v3.fal.media/files/upscaled.mp4", content_type: "video/mp4" },
        }),
      });
      assert.strictEqual(calls[1].endpointId, "topaz/upscale/video/precision");
      assert.deepStrictEqual(calls[1].opts.input, {
        video_url: "https://cdn.example.com/clip.mp4",
        upscale_factor: 2,
        model: "Proteus",
        target_fps: 60,
        H264_output: false,
      });
      assert.strictEqual(vid.videos[0].url, "https://v3.fal.media/files/upscaled.mp4");

      // 3. nano_banana_2_1 edit (image_urls merge, 1k->1K, medium->minimal)
      const nano2 = await runModel({
        modelId: "nano_banana_2_1",
        prompt: "Change jacket to red leather",
        params: {
          images: ["https://cdn.example.com/src.png", "https://cdn.example.com/ref.png"],
          resolution: "1k",
          thinking_level: "medium",
          aspect_ratio: "3:4",
          output_count: 1,
        },
        userId: "u-fal",
        sdkClient: makeFalClient({ images: [{ url: "https://v3.fal.media/files/nano2-edit.png" }] }),
      });
      assert.strictEqual(calls[2].endpointId, "fal-ai/nano-banana-2/edit");
      assert.deepStrictEqual(calls[2].opts.input, {
        prompt: "Change jacket to red leather",
        image_urls: ["https://cdn.example.com/src.png", "https://cdn.example.com/ref.png"],
        aspect_ratio: "3:4",
        resolution: "1K",
        num_images: 1,
        thinking_level: "minimal",
      });
      assert.strictEqual(nano2.images[0].url, "https://v3.fal.media/files/nano2-edit.png");

      // 4. nanobana_pro edit (2k->2K)
      await runModel({
        modelId: "nanobana_pro",
        prompt: "Futuristic city",
        params: { input_image: "https://cdn.example.com/base.png", resolution: "2k" },
        userId: "u-fal",
        sdkClient: makeFalClient({ images: [{ url: "https://v3.fal.media/files/nanopro-edit.png" }] }),
      });
      assert.strictEqual(calls[3].endpointId, "fal-ai/nano-banana-pro/edit");
      assert.strictEqual(calls[3].opts.input.resolution, "2K");
      assert.deepStrictEqual(calls[3].opts.input.image_urls, ["https://cdn.example.com/base.png"]);

      // Error classification (402 quota, 429 rate limit, 503 unavailable, 422 validation, timeout)
      const errorCases = [
        { thrown: Object.assign(new Error("Exhausted balance"), { status: 402 }), code: "PROVIDER_QUOTA_EXCEEDED", retryable: false },
        { thrown: Object.assign(new Error("Too many requests"), { status: 429 }), code: "RATE_LIMITED", retryable: true },
        { thrown: Object.assign(new Error("Service unavailable"), { status: 503 }), code: "PROVIDER_UNAVAILABLE", retryable: true },
        {
          thrown: Object.assign(new Error("Unprocessable Entity"), {
            status: 422,
            body: { detail: [{ loc: ["body", "image_url"], msg: "invalid URL" }] },
          }),
          code: "INVALID_INPUT_REJECTED_BY_PROVIDER",
          retryable: false,
        },
      ];
      for (const tc of errorCases) {
        await assert.rejects(
          () =>
            runModel({
              modelId: "bria_remove_background_2_0",
              params: { input_image: "https://cdn.example.com/a.png" },
              userId: "u-fal-err",
              sdkClient: { subscribe: async () => { throw tc.thrown; } },
            }),
          (err) => err.code === tc.code && err.retryable === tc.retryable
        );
      }

      await assert.rejects(
        () =>
          runModel({
            modelId: "bria_remove_background_2_0",
            params: { input_image: "https://cdn.example.com/a.png" },
            userId: "u-fal-to",
            timeoutMs: 25,
            sdkClient: { subscribe: () => new Promise(() => {}) },
          }),
        (err) => err.code === "PROVIDER_TIMEOUT" && err.statusCode === 504 && err.retryable === true
      );
    });

    it("Higgsfield SDK runner: Cinema Studio, Genjutsu, multi-route Wan/Qwen, allowedFields stripping, and error classification", async () => {
      const calls = [];
      const fakeSdkClient = {
        subscribe: async (endpoint, opts) => {
          calls.push({ endpoint, opts });
          return {
            status: "completed",
            request_id: `hf-req-${calls.length}`,
            video: { url: "https://cdn.higgsfield.ai/out.mp4" },
            images: [{ url: "https://cdn.higgsfield.ai/out.png" }],
          };
        },
      };

      // 1. Cinema Studio 4.0 full camera/style + multimodal refs + withPolling
      const cs = await runModel({
        modelId: "cinema_studio_4",
        prompt: "Wide shot of <<<image_1>>> at sunset",
        params: {
          images: ["https://cdn.example.com/hero.jpg"],
          reference_videos: ["https://cdn.example.com/ref.mp4"],
          duration: 10,
          resolution: "720p",
          aspect_ratio: "21:9",
          camera_lens: "anamorphic",
          camera_movement: "tracking",
          color_palette: "neon-rain-at-midnight",
        },
        userId: "u-hf",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(cs.videos[0].url, "https://cdn.higgsfield.ai/out.mp4");
      assert.strictEqual(calls[0].endpoint, "higgsfield/cinema-studio/4.0");
      assert.strictEqual(calls[0].opts.withPolling, true);
      assert.deepStrictEqual(calls[0].opts.input.image_urls, ["https://cdn.example.com/hero.jpg"]);
      assert.deepStrictEqual(calls[0].opts.input.video_urls, ["https://cdn.example.com/ref.mp4"]);
      assert.strictEqual(calls[0].opts.input.camera_lens, "anamorphic");

      // 2. Genjutsu motion transfer
      await runModel({
        modelId: "genjutsu_motion_transfer",
        params: {
          input_video: "https://cdn.example.com/drive.mp4",
          images: ["https://cdn.example.com/char.png"],
          resolution: "1080p",
        },
        userId: "u-hf",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(calls[1].endpoint, "higgsfield/genjutsu/motion-transfer/v1.0");
      assert.deepStrictEqual(calls[1].opts.input, {
        video_url: "https://cdn.example.com/drive.mp4",
        image_urls: ["https://cdn.example.com/char.png"],
        resolution: "1080p",
      });

      // 3. Kling 3.0 Turbo I2V strips unsupported aspect_ratio via allowedFields
      await runModel({
        modelId: "kling_3_0_turbo",
        prompt: "slow pan",
        params: { input_image: "https://cdn.example.com/start.jpg" },
        userId: "u-hf",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(calls[2].endpoint, "kling-video/v3.0-turbo/image-to-video");
      assert.strictEqual(calls[2].opts.input.aspect_ratio, undefined);
      assert.strictEqual(calls[2].opts.input.image_url, "https://cdn.example.com/start.jpg");

      // 4. Kling 2.6 Pro maps generate_audio: false -> sound: "off"
      await runModel({
        modelId: "kling_2_6_pro",
        prompt: "ocean storm",
        params: { generate_audio: false },
        userId: "u-hf",
        sdkClient: fakeSdkClient,
      });
      assert.strictEqual(calls[3].opts.input.sound, "off");

      // 5. Wan 3.0 multi-route T2V / I2V / R2V & Qwen Image 3 T2I / edit
      await runModel({ modelId: "wan_3_0", prompt: "t2v", userId: "u-hf", sdkClient: fakeSdkClient });
      await runModel({ modelId: "wan_3_0", prompt: "i2v", params: { input_image: "https://cdn.example.com/a.jpg" }, userId: "u-hf", sdkClient: fakeSdkClient });
      await runModel({ modelId: "wan_3_0", prompt: "r2v", params: { images: ["https://cdn.example.com/a.jpg"] }, userId: "u-hf", sdkClient: fakeSdkClient });
      await runModel({ modelId: "qwen_image_3", prompt: "oasis", userId: "u-hf", sdkClient: fakeSdkClient });
      await runModel({ modelId: "qwen_image_3", prompt: "night", params: { images: ["https://cdn.example.com/a.jpg"] }, userId: "u-hf", sdkClient: fakeSdkClient });
      assert.strictEqual(calls[4].endpoint, "alibaba/wan-3.0/text-to-video");
      assert.strictEqual(calls[5].endpoint, "alibaba/wan-3.0/image-to-video");
      assert.strictEqual(calls[6].endpoint, "alibaba/wan-3.0/reference-to-video");
      assert.strictEqual(calls[7].endpoint, "alibaba/qwen-image-3/text-to-image");
      assert.strictEqual(calls[8].endpoint, "alibaba/qwen-image-3/edit");

      // Terminal NSFW & failed responses + SDK errors
      await assert.rejects(
        () =>
          runModel({
            modelId: "soul_2",
            prompt: "blocked",
            userId: "u-hf-err",
            sdkClient: { subscribe: async () => ({ status: "nsfw", request_id: "hf-nsfw-1" }) },
          }),
        (err) => err.name === "ProviderContentPolicyError" && err.retryable === false
      );

      await assert.rejects(
        () =>
          runModel({
            modelId: "soul_2",
            prompt: "fail",
            userId: "u-hf-err",
            sdkClient: { subscribe: async () => ({ status: "failed", request_id: "hf-fail-1", error: "Upstream render failed" }) },
          }),
        (err) => err.code === "PROVIDER_JOB_FAILED" && err.terminal === true && err.retryable === false
      );

      const sdkErrors = [
        { thrown: new AuthenticationError("Invalid credentials"), code: "MISSING_CREDENTIAL", retryable: false },
        { thrown: new NotEnoughCreditsError(), code: "PROVIDER_QUOTA_EXCEEDED", retryable: false },
        { thrown: new HfValidationError([{ loc: ["body", "prompt"], msg: "field required" }]), code: "INVALID_INPUT_REJECTED_BY_PROVIDER", retryable: false },
        { thrown: Object.assign(new Error("account_queue_full"), { statusCode: 429 }), code: "RATE_LIMITED", retryable: true },
        { thrown: Object.assign(new Error("Model disabled"), { statusCode: 503 }), code: "PROVIDER_UNAVAILABLE", retryable: true },
      ];
      for (const tc of sdkErrors) {
        await assert.rejects(
          () =>
            runModel({
              modelId: "soul_2",
              prompt: "test",
              userId: "u-hf-err",
              sdkClient: { subscribe: async () => { throw tc.thrown; } },
            }),
          (err) => err.code === tc.code && err.retryable === tc.retryable
        );
      }

      await assert.rejects(
        () =>
          runModel({
            modelId: "soul_2",
            prompt: "slow",
            userId: "u-hf-to",
            timeoutMs: 25,
            sdkClient: { subscribe: () => new Promise(() => {}) },
          }),
        (err) => err.code === "PROVIDER_TIMEOUT" && err.statusCode === 504 && err.retryable === true
      );
    });

    it("LTX runner: maps input_video -> video_uri, polls 1200ms then 5000ms with AbortSignal, preserves BullMQ jobId, and classifies quota failure", async () => {
      const delays = [];
      const pollSignals = [];
      const capturedLogs = [];
      let submittedBody = null;
      let pollCount = 0;

      const origInfo = baseLogger.info;
      const origDebug = baseLogger.debug;
      const origWarn = baseLogger.warn;
      baseLogger.info = function (obj, msg) {
        capturedLogs.push({ obj, msg });
        return origInfo.call(this, obj, msg);
      };
      baseLogger.debug = function (obj, msg) {
        capturedLogs.push({ obj, msg });
        return origDebug.call(this, obj, msg);
      };
      baseLogger.warn = function (obj, msg) {
        capturedLogs.push({ obj, msg });
        return origWarn.call(this, obj, msg);
      };

      const fakeFetch = async (_url, init = {}) => {
        if (init.method === "POST") {
          submittedBody = JSON.parse(init.body);
          return { ok: true, status: 202, text: async () => JSON.stringify({ id: "ltx-provider-job-777" }) };
        }
        pollSignals.push(init.signal);
        pollCount += 1;
        if (pollCount === 1) {
          return { ok: true, status: 200, json: async () => ({ status: "in_progress" }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: "completed", result: { video_url: "https://cdn.ltx.io/final.mp4" } }),
        };
      };

      try {
        const res = await runWithContext({ jobId: "bullmq-job-999" }, () =>
          runModel({
            modelId: "ltx_2_3_pro",
            prompt: "Neon skyline",
            params: { duration: 8, resolution: "1080p", aspect_ratio: "16:9" },
            userId: "u-ltx",
            credential: "test-ltx-key",
            fetchFn: fakeFetch,
            sleeper: async (ms) => { delays.push(ms); },
          })
        );

        assert.strictEqual(res.videos[0].url, "https://cdn.ltx.io/final.mp4");
        assert.deepStrictEqual(delays, [1200, 5000]);
        assert.strictEqual(pollSignals.length, 2);
        assert.ok(pollSignals.every((s) => s instanceof AbortSignal));

        const ltxJobLogs = capturedLogs.filter(
          (entry) => typeof entry.msg === "string" && entry.msg.includes("[LTX]") && entry.obj?.providerJobId
        );
        assert.ok(ltxJobLogs.length >= 2);
        for (const entry of ltxJobLogs) {
          assert.strictEqual(entry.obj.providerJobId, "ltx-provider-job-777");
          assert.strictEqual(entry.obj.jobId, "bullmq-job-999");
        }

        // ltx_retake maps semantic input_video -> providerField video_uri
        let retakeBody = null;
        await runModel({
          modelId: "ltx_retake",
          prompt: "retake segment",
          params: { input_video: "https://cdn.example.com/input.mp4", start_time: 1.5, duration: 4 },
          userId: "u-ltx-retake",
          credential: "test-ltx-key",
          sleeper: async () => {},
          fetchFn: async (_url, init = {}) => {
            if (init.method === "POST") {
              retakeBody = JSON.parse(init.body);
              return { ok: true, status: 202, text: async () => JSON.stringify({ id: "ltx-retake-1" }) };
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({ status: "completed", result: { video_url: "https://cdn.example.com/retake.mp4" } }),
            };
          },
        });
        assert.strictEqual(retakeBody.video_uri, "https://cdn.example.com/input.mp4");
        assert.strictEqual(retakeBody.input_video, undefined);
        assert.strictEqual(submittedBody.prompt, "Neon skyline");

        // Terminal insufficient_funds_error -> PROVIDER_QUOTA_EXCEEDED (503 scrubbed maintenance message)
        await assert.rejects(
          () =>
            runModel({
              modelId: "ltx_2_3_fast",
              prompt: "quota fail",
              params: { duration: 8, resolution: "720p", aspect_ratio: "16:9" },
              userId: "u-ltx-quota",
              credential: "test-ltx-key",
              sleeper: async () => {},
              fetchFn: async (_url, init = {}) => {
                if (init.method === "POST") {
                  return { ok: true, status: 202, text: async () => JSON.stringify({ id: "ltx-quota-1" }) };
                }
                return {
                  ok: true,
                  status: 200,
                  json: async () => ({
                    status: "failed",
                    error: { type: "insufficient_funds_error", message: "Insufficient funds" },
                  }),
                };
              },
            }),
          (err) =>
            err.code === "PROVIDER_QUOTA_EXCEEDED" &&
            err.statusCode === 503 &&
            err.retryable === false &&
            /upstream provider maintenance/i.test(err.safeMessage || "") &&
            !/insufficient funds/i.test(err.safeMessage || "")
        );
      } finally {
        baseLogger.info = origInfo;
        baseLogger.debug = origDebug;
        baseLogger.warn = origWarn;
      }
    });
  });

  describe("6. Retry-After Fast-Fail & Selective Circuit Breaker via runModel", () => {
    it("respects Retry-After <= maxBackoffMs, fails fast when retryAfterMs > maxBackoffMs, and defaults to 0 retries", async () => {
      // 1. Default maxRetries=0 -> fails fast on 504 (1 attempt, 0 sleeps)
      let attempts = 0;
      let sleeps = [];
      await assert.rejects(
        () =>
          runModel({
            modelId: "nano_banana_2_1",
            prompt: "default fast fail",
            userId: "u-retry-0",
            sleeper: async (ms) => { sleeps.push(ms); },
            providerExecutor: async () => {
              attempts += 1;
              throw Object.assign(new Error("Gateway timeout"), { statusCode: 504, retryable: true });
            },
          }),
        (err) => err.statusCode === 504 && err.code === "PROVIDER_TIMEOUT"
      );
      assert.strictEqual(attempts, 1);
      assert.strictEqual(sleeps.length, 0);

      // 2. Google retryDelay "12s" > maxBackoffMs (2000ms) -> fails fast on attempt 1
      attempts = 0;
      sleeps = [];
      await assert.rejects(
        () =>
          runModel({
            modelId: "nano_banana_2_1",
            prompt: "long retry delay",
            userId: "u-retry-fast",
            maxRetries: 3,
            maxBackoffMs: 2000,
            sleeper: async (ms) => { sleeps.push(ms); },
            providerExecutor: async () => {
              attempts += 1;
              throw Object.assign(new Error("Rate limit reached"), {
                statusCode: 429,
                details: [{ retryDelay: "12s" }],
              });
            },
          }),
        (err) => err.statusCode === 429 && err.retryAfterMs === 12000
      );
      assert.strictEqual(attempts, 1);
      assert.strictEqual(sleeps.length, 0);

      // 3. Retry-After: "1" (1000ms) <= maxBackoffMs (2000ms) -> waits 1000ms and succeeds on attempt 2
      attempts = 0;
      sleeps = [];
      const ok = await runModel({
        modelId: "nano_banana_2_1",
        prompt: "short retry delay",
        userId: "u-retry-ok",
        maxRetries: 2,
        maxBackoffMs: 2000,
        randomFn: () => 0.5,
        sleeper: async (ms) => { sleeps.push(ms); },
        providerExecutor: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error("Rate limit reached"), {
              statusCode: 429,
              headers: { "Retry-After": "1" },
            });
          }
          return { images: [{ url: "https://v3.fal.media/files/recovered.png" }] };
        },
      });
      assert.strictEqual(ok.images[0].url, "https://v3.fal.media/files/recovered.png");
      assert.strictEqual(attempts, 2);
      assert.deepStrictEqual(sleeps, [1000]);
    });

    it("selective CB skips 400/422 user faults, trips OPEN after 5 upstream faults, and throws non-retryable CIRCUIT_BREAKER_OPEN", async () => {
      // Dedicated model for CB isolation so opening its breaker never affects other tests
      const cbModel = "ltx_2_5_fast";
      const cbParams = { duration: 8, resolution: "720p", aspect_ratio: "16:9" };

      // 1. Six consecutive 400 user faults + one terminal 422 must NOT open the circuit breaker
      for (let i = 0; i < 6; i++) {
        await assert.rejects(
          () =>
            runModel({
              modelId: cbModel,
              prompt: "bad input",
              params: cbParams,
              userId: "u-cb",
              runtimeExecutor: {
                execute: async () => {
                  throw Object.assign(new Error("Invalid aspect ratio"), { statusCode: 400 });
                },
              },
            }),
          (err) => err.code === "INVALID_INPUT_REJECTED_BY_PROVIDER"
        );
      }

      await assert.rejects(
        () =>
          runModel({
            modelId: cbModel,
            prompt: "policy block",
            params: cbParams,
            userId: "u-cb",
            runtimeExecutor: {
              execute: async () => {
                throw Object.assign(new Error("Content policy rejected"), {
                  statusCode: 422,
                  terminal: true,
                  code: "PROVIDER_JOB_FAILED",
                });
              },
            },
          }),
        (err) => err.code === "PROVIDER_JOB_FAILED" && err.statusCode === 422
      );

      // Verify CB is still CLOSED by executing a successful call? Better: fire 5 upstream faults right after —
      // if 400/422 had counted, the breaker would already be OPEN before fault #5.
      const upstreamFaults = [
        Object.assign(new Error("Unavailable"), { statusCode: 503 }),
        Object.assign(new Error("Timeout"), { statusCode: 504 }),
        Object.assign(new Error("Rate limit"), { statusCode: 429 }),
        Object.assign(new Error("Insufficient funds"), { statusCode: 402, terminal: true }),
        Object.assign(new Error("Server error"), { statusCode: 500 }),
      ];

      let dispatched = 0;
      for (const fault of upstreamFaults) {
        await assert.rejects(
          () =>
            runModel({
              modelId: cbModel,
              prompt: "upstream fault",
              params: cbParams,
              userId: "u-cb",
              runtimeExecutor: {
                execute: async () => {
                  dispatched += 1;
                  throw fault;
                },
              },
            }),
          (err) => err.code !== "CIRCUIT_BREAKER_OPEN"
        );
      }
      assert.strictEqual(dispatched, 5, "All 5 upstream faults must have been dispatched before CB opened");

      // Next call must short-circuit with non-retryable CIRCUIT_BREAKER_OPEN without invoking executor
      let calledWhenOpen = false;
      await assert.rejects(
        () =>
          runModel({
            modelId: cbModel,
            prompt: "blocked by open cb",
            params: cbParams,
            userId: "u-cb",
            runtimeExecutor: {
              execute: async () => {
                calledWhenOpen = true;
                return { status: "completed", result: { video_url: "https://cdn.example.com/nope.mp4" } };
              },
            },
          }),
        (err) =>
          err.code === "CIRCUIT_BREAKER_OPEN" &&
          err.retryable === false &&
          err.statusCode === 503 &&
          err.category === "UPSTREAM_FAULT"
      );
      assert.strictEqual(calledWhenOpen, false);
    });
  });

  describe("7. runModel LLM/Vision NoCharge Defense, UserId Enforcement, Timeout & Google Runner Abort", () => {
    function makeMockExecutor(capturedOptions) {
      return {
        execute: async ({ options }) => {
          capturedOptions.push(options);
          return {
            text: '```json\n{"is_safe": true, "description": "Mock response"}\n```',
            content: '```json\n{"is_safe": true, "description": "Mock response"}\n```',
            metadata: { modelId: "mock-model" },
          };
        },
      };
    }

    it("rejects missing userId without approved internal reason, rejects spoofed noCharge, allows approved internal call, and neutralizes noCharge tampering", async () => {
      const captured = [];
      const mockExecutor = makeMockExecutor(captured);

      await assert.rejects(
        () => runModel({ modelId: "gemini-3.1-flash-lite", prompt: "Unauthenticated call", runtimeExecutor: mockExecutor }),
        /(userId is required|noCharge|internal)/i
      );
      assert.strictEqual(captured.length, 0);

      await assert.rejects(
        () =>
          runModel({
            modelId: "gemini-3.1-flash-lite",
            prompt: "Unauthenticated noCharge bypass",
            noCharge: true,
            runtimeExecutor: mockExecutor,
          }),
        (err) => err.code === "BILLING_CONTEXT_MISSING" && err.statusCode === 500
      );
      assert.strictEqual(captured.length, 0);

      await assert.rejects(
        () =>
          runModel({
            modelId: "gemini-3.1-flash-lite",
            prompt: "Spoofed internal reason",
            internal: true,
            reason: "hacker-custom-free-tier",
            runtimeExecutor: mockExecutor,
          }),
        /(userId is required|noCharge|internal)/i
      );
      assert.strictEqual(captured.length, 0);

      const internalRes = await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Internal moderation",
        isInternal: true,
        reason: "internal-platform-llm",
        jsonMode: true,
        runtimeExecutor: mockExecutor,
      });
      assert.deepStrictEqual(internalRes.json, { is_safe: true, description: "Mock response" });
      assert.strictEqual(captured.length, 1);
      assert.strictEqual(captured[0].noCharge, true);
      assert.strictEqual(captured[0].reason, "internal-platform-llm");

      await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Paid user request",
        userId: "user-paid-123",
        runtimeExecutor: mockExecutor,
      });
      assert.strictEqual(captured[1].userId, "user-paid-123");
      assert.strictEqual(captured[1].noCharge, false);

      // Caller attempting to pass noCharge: true with userId has noCharge neutralized
      await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Tampered request",
        userId: "user-paid-123",
        noCharge: true,
        reason: "internal-platform-llm",
        internal: true,
        runtimeExecutor: mockExecutor,
      });
      assert.strictEqual(captured[2].userId, "user-paid-123");
      assert.strictEqual(captured[2].noCharge, false);
    });

    it("forwards timeoutMs, rejects with transient PROVIDER_TIMEOUT on expiry, and aborts Google runner AbortSignal", async () => {
      const captured = [];
      const mockExecutor = makeMockExecutor(captured);

      await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Quick prompt",
        userId: "u-to-fwd",
        timeoutMs: 15000,
        runtimeExecutor: mockExecutor,
      });
      assert.strictEqual(captured[0].timeoutMs, 15000);

      let hangingTimer = null;
      const hangingExecutor = {
        execute: () =>
          new Promise((resolve) => {
            hangingTimer = setTimeout(() => resolve({ content: "late" }), 5000);
            if (typeof hangingTimer.unref === "function") hangingTimer.unref();
          }),
      };

      try {
        await assert.rejects(
          () =>
            runModel({
              modelId: "gemini-3.1-flash-lite",
              prompt: "Hanging prompt",
              userId: "u-to-exp",
              timeoutMs: 35,
              runtimeExecutor: hangingExecutor,
            }),
          (err) => err.code === "PROVIDER_TIMEOUT" && err.statusCode === 504 && err.retryable === true
        );
      } finally {
        if (hangingTimer) clearTimeout(hangingTimer);
      }

      // Real Google GenAI runner path through runModel with sdkClient
      let capturedSignal = null;
      let googleTimer = null;
      const hangingGoogleClient = {
        models: {
          generateContent: (sdkPayload) => {
            capturedSignal = sdkPayload.config?.abortSignal || null;
            return new Promise((resolve) => {
              googleTimer = setTimeout(() => resolve({ text: "late" }), 5000);
              if (typeof googleTimer.unref === "function") googleTimer.unref();
            });
          },
        },
      };

      try {
        await assert.rejects(
          () =>
            runModel({
              modelId: "gemini-3.1-flash-lite",
              prompt: "Google timeout test",
              userId: "u-google-to",
              timeoutMs: 35,
              sdkClient: hangingGoogleClient,
            }),
          (err) => err.code === "PROVIDER_TIMEOUT" && err.statusCode === 504 && err.retryable === true
        );
        assert.ok(capturedSignal, "Expected AbortSignal to be passed into Google SDK config");
        assert.strictEqual(capturedSignal.aborted, true, "Expected AbortSignal to be aborted on timeout");
      } finally {
        if (googleTimer) clearTimeout(googleTimer);
      }
    });

    it("forwards explicit maxTokens to Google config.maxOutputTokens without leaking maxTokens into runner options", async () => {
      const capturedPayloads = [];
      const fakeGoogleClient = {
        models: {
          generateContent: async (sdkPayload) => {
            capturedPayloads.push(sdkPayload);
            return { text: "Bounded output" };
          },
        },
      };

      const res = await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Keep this concise",
        userId: "u-max-tokens-explicit",
        maxTokens: 256,
        sdkClient: fakeGoogleClient,
      });

      assert.strictEqual(res.content, "Bounded output");
      assert.strictEqual(capturedPayloads.length, 1);
      assert.strictEqual(capturedPayloads[0].config?.maxOutputTokens, 256);

      const capturedOptions = [];
      const mockExecutor = makeMockExecutor(capturedOptions);
      await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Check runner options isolation",
        userId: "u-max-tokens-opts",
        maxTokens: 256,
        runtimeExecutor: mockExecutor,
      });

      assert.strictEqual(capturedOptions.length, 1);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(capturedOptions[0], "maxTokens"), false);
      assert.strictEqual(capturedOptions[0].maxTokens, undefined);
    });

    it("preserves manifest default 2048 when maxTokens is omitted/null/undefined and supports options.maxTokens fallback without leaking", async () => {
      const capturedPayloads = [];
      const fakeGoogleClient = {
        models: {
          generateContent: async (sdkPayload) => {
            capturedPayloads.push(sdkPayload);
            return { text: "Default output" };
          },
        },
      };

      // Omitted, undefined, and null must all keep manifest default 2048
      await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Omitted maxTokens",
        userId: "u-max-tokens-default",
        sdkClient: fakeGoogleClient,
      });
      await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Undefined maxTokens",
        userId: "u-max-tokens-default",
        maxTokens: undefined,
        sdkClient: fakeGoogleClient,
      });
      await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Null maxTokens",
        userId: "u-max-tokens-default",
        maxTokens: null,
        sdkClient: fakeGoogleClient,
      });

      assert.strictEqual(capturedPayloads.length, 3);
      for (const payload of capturedPayloads) {
        assert.strictEqual(payload.config?.maxOutputTokens, 2048);
      }

      // options.maxTokens fallback when top-level maxTokens is omitted
      const callerNestedOptions = { maxTokens: 128, caller: "flow-engine" };
      await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Nested options maxTokens",
        userId: "u-max-tokens-nested",
        options: callerNestedOptions,
        sdkClient: fakeGoogleClient,
      });
      assert.strictEqual(capturedPayloads[3].config?.maxOutputTokens, 128);
      assert.strictEqual(callerNestedOptions.maxTokens, 128, "Must not mutate caller-supplied options object");

      // Top-level maxTokens takes precedence over options.maxTokens
      await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Top-level wins over nested",
        userId: "u-max-tokens-precedence",
        maxTokens: 512,
        options: { maxTokens: 128 },
        sdkClient: fakeGoogleClient,
      });
      assert.strictEqual(capturedPayloads[4].config?.maxOutputTokens, 512);

      // Verify options.maxTokens does not leak into runner options
      const capturedOptions = [];
      const mockExecutor = makeMockExecutor(capturedOptions);
      await runModel({
        modelId: "gemini-3.1-flash-lite",
        prompt: "Nested options leak check",
        userId: "u-max-tokens-nested-leak",
        options: { maxTokens: 128, caller: "flow-engine" },
        runtimeExecutor: mockExecutor,
      });
      assert.strictEqual(capturedOptions.length, 1);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(capturedOptions[0], "maxTokens"), false);
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(capturedOptions[0].options || {}, "maxTokens"),
        false
      );
    });

    it("rejects invalid maxTokens values cleanly without calling the provider SDK", async () => {
      let sdkCalls = 0;
      const fakeGoogleClient = {
        models: {
          generateContent: async () => {
            sdkCalls += 1;
            return { text: "Should not run" };
          },
        },
      };

      for (const invalidValue of [0, -5, 1.5, "abc", "", Number.NaN, Number.POSITIVE_INFINITY]) {
        await assert.rejects(
          () =>
            runModel({
              modelId: "gemini-3.1-flash-lite",
              prompt: "Invalid maxTokens",
              userId: "u-max-tokens-invalid",
              maxTokens: invalidValue,
              sdkClient: fakeGoogleClient,
            }),
          (err) =>
            err.name === "ValidationError" &&
            err.code === "VALIDATION_ERROR" &&
            err.statusCode === 400 &&
            err.field === "max_tokens",
          `Expected ValidationError for maxTokens=${String(invalidValue)}`
        );
      }

      // Also reject invalid maxTokens passed through options.maxTokens
      await assert.rejects(
        () =>
          runModel({
            modelId: "gemini-3.1-flash-lite",
            prompt: "Invalid nested maxTokens",
            userId: "u-max-tokens-invalid-nested",
            options: { maxTokens: -10 },
            sdkClient: fakeGoogleClient,
          }),
        (err) =>
          err.name === "ValidationError" &&
          err.code === "VALIDATION_ERROR" &&
          err.statusCode === 400 &&
          err.field === "max_tokens"
      );

      assert.strictEqual(sdkCalls, 0);
    });
  });
});
