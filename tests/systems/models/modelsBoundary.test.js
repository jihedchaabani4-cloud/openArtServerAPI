import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as modelsTools from "#models/tools";
import { run } from "../../../src/systems/models/internal/execution/modelRunner.js";
import {
  initRegistry,
  getRegistry,
  getModel,
  getModelBindings,
  ALLOWED_MODEL_TASKS,
  ALLOWED_MODEL_BADGES,
  ALLOWED_MODEL_STATUSES,
} from "../../../src/systems/models/internal/registry/modelRegistry.js";
import { validateCanonicalInput } from "../../../src/systems/models/internal/schema/schemaValidator.js";
import { resolveExecutionPlan, resolveBindingForTest } from "../../../src/systems/models/internal/registry/bindingResolver.js";
import { resolveProviderRoute } from "../../../src/systems/models/internal/runtime/providerRuntimeRegistry.js";
import { calculateCost as calculateCostInternal } from "../../../src/systems/models/internal/services/catalogQueries.js";
import { InMemoryIdempotencyStore } from "../../../src/systems/models/internal/execution/idempotencyStore.js";
import { run as runLtx } from "../../../src/systems/models/internal/runtime/ltx/runner.js";
import {
  ValidationError,
  UnsupportedCapabilityError,
  OutputContractViolationError,
  ConfigIntegrityError,
  NoEligibleBindingError,
} from "../../../src/systems/models/internal/errors.js";

// models test helper: combine public tools with internal helpers for internal engine tests
const models = {
  ...modelsTools,
  run,
  initRegistry,
  ValidationError,
  UnsupportedCapabilityError,
  OutputContractViolationError,
  ConfigIntegrityError,
};

const apiRoot = process.cwd();

describe("Sealed Models Subsystem Architecture", () => {
  before(() => {
    models.initRegistry({ forceReload: true });
  });

  // ── 1. PUBLIC API CONTRACT TESTS ──────────────────────────────────────────
  describe("1. Public API Contract & Surface", () => {
    it("should export ONLY the exact 13 sealed public functions and standard error classes", () => {
      const expectedExports = [
        "getCatalog",
        "getModelConfig",
        "getModelSchema",
        "validateModelInputs",
        "calculateCost",
        "executeGeneration",
        "executeLLM",
        "reloadRegistry",
        // Canonical Typed Error Classes
        "ModelsError",
        "ModelsValidationError",
        "ModelsNotFoundError",
        "ModelsConfigurationError",
        "ModelsProviderError",
      ];

      assert.deepStrictEqual(
        Object.keys(modelsTools).sort(),
        [...expectedExports].sort(),
        "Public #models/tools surface must contain ONLY the 13 sealed exports"
      );
    });

    it("should NOT leak internal submodules, legacy services, or binding resolution functions on the public facade", () => {
      const forbiddenInternalNames = [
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
        "LLMService",
        "PromptService",
        "PricingService",
        "llmService",
        "promptService",
        "initRegistry",
        "getRegistryStats",
        "ALLOWED_INTERNAL_REASONS",
        "BillingContextMissingError",
        "ModelsSystemError",
        "ValidationError",
        "MissingOptionError",
        "ProviderTransientError",
        "ProviderRequestError",
        "OutputContractViolationError",
        "UnsupportedCapabilityError",
        "UnknownModelFamilyError",
        "UnknownOperationError",
        "BindingNotFoundError",
        "BindingModelMismatchError",
        "BindingOperationMismatchError",
        "ConfigIntegrityError",
        "default",
      ];

      for (const name of forbiddenInternalNames) {
        assert.strictEqual(
          modelsTools[name],
          undefined,
          `Forbidden internal submodule or function "${name}" must NOT be exposed on models facade`
        );
      }
    });

    it("getCatalog() returns pure model offering and does NOT leak provider IDs", () => {
      const catalog = models.getCatalog();
      assert.ok(Array.isArray(catalog));
      assert.ok(catalog.length > 0);

      const nanobana = catalog.find((m) => m.modelFamily === "nanobana_pro" || m.modelId === "nanobana_pro");
      assert.ok(nanobana, "Expected nanobana_pro in catalog");
      assert.strictEqual(nanobana.domain, "image");

      assert.strictEqual(nanobana.activeProviders, undefined, "activeProviders must not leak into catalog");
      assert.strictEqual(nanobana.providers, undefined, "providers must not leak into catalog");

      const schema = models.getModelSchema("nanobana_pro");
      assert.ok(schema.parameters.prompt);
      assert.strictEqual(schema.parameters.prompt.required, true);

      const stats = models.reloadRegistry();
      assert.strictEqual(stats.reloaded, true);
      assert.ok(typeof stats.models === "number" && stats.models > 0);
      assert.strictEqual(stats.providers, undefined);
      assert.strictEqual(stats.bindings, undefined);
    });

    it("external callers can validate canonical input via public API (no operation argument)", () => {
      const validated = models.validateModelInputs("nanobana_pro", {
        prompt: "Cyberpunk Tunis",
        aspect_ratio: "16:9",
        resolution: "2k",
      });
      assert.strictEqual(validated.prompt, "Cyberpunk Tunis");
      assert.strictEqual(validated.aspect_ratio, "16:9");
      assert.strictEqual(validated.resolution, "2k");

      assert.throws(
        () => models.validateModelInputs("nanobana_pro", {}),
        (err) => err instanceof models.ValidationError
      );
    });
  });

  // ── 2. BILLING & FINANCIAL ISOLATION ──────────────────────────────────────
  describe("2. Billing & Financial Isolation", () => {
    it("calculateCost returns deterministic pricing and does NOT interact with any wallet", () => {
      const cleanInput = {
        prompt: "Cyberpunk Tunis",
        aspect_ratio: "16:9",
        resolution: "2k",
      };

      const cost = models.calculateCost("nanobana_pro", cleanInput);
      assert.strictEqual(typeof cost, "number");
      assert.ok(cost > 0, "Expected positive credit cost");
      assert.strictEqual(cost, models.calculateCost("nanobana_pro", cleanInput));
    });

    it("models facade does NOT expose wallet reservation errors or wallet methods", () => {
      assert.strictEqual(models.InsufficientCreditsError, undefined);
      assert.strictEqual(models.ReservationExpiredError, undefined);

      const modelsExports = Object.keys(models);
      const walletTerms = ["hold", "commit", "release", "reserve", "wallet", "ledger", "balance", "deduct"];
      for (const term of walletTerms) {
        for (const exp of modelsExports) {
          assert.strictEqual(
            exp.toLowerCase().includes(term),
            false,
            `Models export "${exp}" violates wallet isolation (contains term "${term}")`
          );
        }
      }
    });

    it("Models calculates cost without touching Wallet; Use Case orchestrates hold -> run -> commit", async () => {
      const walletEvents = [];
      const mockWalletService = {
        hold: async (userId, cost) => {
          walletEvents.push({ action: "hold", userId, cost });
          return { holdId: "h-123" };
        },
        commit: async (holdId) => {
          walletEvents.push({ action: "commit", holdId });
        },
      };

      const cost = models.calculateCost("nano_banana_2_1", { prompt: "Billing test", resolution: "1k" });
      assert.strictEqual(cost, 10);
      assert.strictEqual(walletEvents.length, 0);

      const hold = await mockWalletService.hold("user-1", cost);
      assert.strictEqual(walletEvents.length, 1);

      const result = await models.run(
        "nano_banana_2_1",
        { prompt: "Billing test", resolution: "1k" },
        {
          userId: "user-1",
          sdkRunner: async () => ({ images: [{ url: "https://cdn.example.com/billed.png" }] }),
        }
      );
      assert.strictEqual(result.status, "success");

      await mockWalletService.commit(hold.holdId);
      assert.strictEqual(walletEvents.length, 2);
      assert.strictEqual(walletEvents[1].action, "commit");
    });
  });

  // ── 3. SEMANTIC-FIRST EXECUTION, PRICING & ROUTE RESOLUTION ───────────────
  describe("3. Semantic-First Execution, Pricing & Provider-Owned Routes", () => {
    it("calculateCost with returnQuote hides provider identity", () => {
      const estimate = models.calculateCost("nano_banana_2_1", { prompt: "Test", resolution: "1k" }, { returnQuote: true });
      assert.strictEqual(typeof estimate, "object");
      assert.strictEqual(estimate.credits, 10);
      assert.strictEqual(estimate.modelId, "nano_banana_2_1");
      assert.strictEqual(estimate.planIdentity, undefined, "Public quote must not leak provider-bearing planIdentity");
    });

    it("nanobana_pro executes via fal.ai edit topology with _input_image and uppercase 2K resolution mapping", async () => {
      let falProviderModelId = null;
      let falPayload = null;
      const res = await models.run(
        "nanobana_pro",
        {
          prompt: "Futuristic city",
          input_image: "https://example.com/base.png",
          resolution: "2k",
        },
        {
          userId: "user-test",
          sdkRunner: async ({ binding, payload }) => {
            falProviderModelId = binding.providerModelId;
            falPayload = payload;
            return { images: [{ url: "https://v3.fal.media/files/out.png" }] };
          },
        }
      );
      assert.strictEqual(falProviderModelId, "fal-ai/nano-banana-pro/edit");
      assert.strictEqual(falPayload.prompt, "Futuristic city");
      assert.strictEqual(falPayload._input_image, "https://example.com/base.png");
      assert.strictEqual(falPayload.resolution, "2K");
      assert.strictEqual(res.images[0].url, "https://v3.fal.media/files/out.png");
    });

    it("seedance_2_5 dynamically resolves Runway text_to_video vs image_to_video routes", async () => {
      let t2vRoute = null;
      let t2vPayload = null;
      await models.run(
        "seedance_2_5",
        { prompt: "camera glides over neon city", duration: 5, generate_audio: true },
        {
          userId: "u-runway-t2v",
          sdkRunner: async ({ binding, payload }) => {
            t2vRoute = binding;
            t2vPayload = payload;
            return { output: ["https://cdn.example.com/t2v.mp4"] };
          },
        }
      );
      assert.strictEqual(t2vRoute.providerId, "runway");
      assert.strictEqual(t2vRoute.routeId, "text_to_video");
      assert.strictEqual(t2vRoute.sdkMethod, "textToVideo");
      assert.strictEqual(t2vPayload.promptText, "camera glides over neon city");
      assert.strictEqual(t2vPayload.audio, true);
      assert.strictEqual(t2vPayload.generate_audio, undefined);

      let i2vRoute = null;
      let i2vPayload = null;
      await models.run(
        "seedance_2_5",
        {
          prompt: "character turns head",
          input_image: "https://example.com/start.png",
          last_frame: "https://example.com/end.png",
          duration: 5,
        },
        {
          userId: "u-runway-i2v",
          sdkRunner: async ({ binding, payload }) => {
            i2vRoute = binding;
            i2vPayload = payload;
            return { output: ["https://cdn.example.com/i2v.mp4"] };
          },
        }
      );
      assert.strictEqual(i2vRoute.providerId, "runway");
      assert.strictEqual(i2vRoute.routeId, "image_to_video");
      assert.strictEqual(i2vRoute.sdkMethod, "imageToVideo");
      assert.strictEqual(i2vPayload._input_image, "https://example.com/start.png");
      assert.strictEqual(i2vPayload._last_frame, "https://example.com/end.png");
    });

    it("ltx_retake maps semantic input_video to providerField video_uri", async () => {
      let executedPayload = null;
      await models.run(
        "ltx_retake",
        {
          input_video: "https://cdn.example.com/input.mp4",
          prompt: "retake this segment",
          start_time: 1.5,
          duration: 4,
        },
        {
          userId: "u-retake-test",
          sdkRunner: async ({ payload }) => {
            executedPayload = payload;
            return { result: { video_url: "https://cdn.example.com/retake.mp4" } };
          },
        }
      );

      assert.ok(executedPayload, "sdkRunner must be invoked");
      assert.strictEqual(executedPayload.video_uri, "https://cdn.example.com/input.mp4");
      assert.strictEqual(executedPayload.input_video, undefined);
      assert.strictEqual(executedPayload.prompt, "retake this segment");
      assert.strictEqual(executedPayload.duration, 4);
    });

    it("gpt_image_2 executes via Runway binding with native quality and promptText mapping", async () => {
      let executedBinding = null;
      let executedPayload = null;
      const result = await models.run(
        "gpt_image_2",
        {
          prompt: "add a party hat",
          input_image: "https://cdn.example.com/cat.png",
          resolution: "2k",
          quality: "high",
        },
        {
          userId: "u-gpt2-runway",
          sdkRunner: async ({ binding, payload }) => {
            executedBinding = binding;
            executedPayload = payload;
            return { output: ["https://cdn.example.com/cat-hat.png"] };
          },
        }
      );

      assert.strictEqual(result.status, "success");
      assert.strictEqual(executedBinding.providerId, "runway");
      assert.strictEqual(executedBinding.sdkMethod, "textToImage");
      assert.strictEqual(executedPayload.promptText, "add a party hat");
      assert.strictEqual(executedPayload.quality, "high");
      assert.strictEqual(executedPayload._input_image, "https://cdn.example.com/cat.png");
      assert.strictEqual(result.images[0].url, "https://cdn.example.com/cat-hat.png");
    });

    it("different raw provider outputs (Runway output[], fal images[{url}]) normalize to canonical images: [{ url }]", async () => {
      const resRunway = await models.run(
        "gpt_image_2",
        { prompt: "Test Runway" },
        {
          userId: "user-1",
          sdkRunner: async () => ({ output: ["https://cdn.example.com/runway.png"] }),
        }
      );
      assert.deepStrictEqual(resRunway.images, [{ url: "https://cdn.example.com/runway.png" }]);

      const resFal = await models.run(
        "nanobana_pro",
        { prompt: "Test fal" },
        {
          userId: "user-1",
          sdkRunner: async () => ({ images: [{ url: "https://v3.fal.media/files/nano.png" }] }),
        }
      );
      assert.deepStrictEqual(resFal.images, [{ url: "https://v3.fal.media/files/nano.png" }]);
    });

    it("throws OutputContractViolationError when provider returns empty or missing URLs", async () => {
      await assert.rejects(
        () =>
          models.run(
            "nano_banana_2_1",
            { prompt: "Empty Test" },
            {
              userId: "user-test",
              sdkRunner: async () => ({ output: [] }),
            }
          ),
        (err) => err instanceof models.OutputContractViolationError
      );
    });

    it("quote/execution plan identity is deterministic and rejects mutated planIdentity fail-fast", async () => {
      const quote = calculateCostInternal("seedance_2_5", { prompt: "quote consistency", duration: 5 }, { returnQuote: true });
      assert.ok(quote.credits > 0);
      assert.ok(quote.planIdentity.includes("seedance_2_5:runway:text_to_video:"));

      const runResult = await models.run(
        "seedance_2_5",
        { prompt: "quote consistency", duration: 5 },
        {
          userId: "u-plan-test",
          planIdentity: quote.planIdentity,
          sdkRunner: async () => ({ output: ["https://cdn.example.com/out.mp4"] }),
        }
      );
      assert.strictEqual(runResult.status, "success");
      assert.strictEqual(runResult.metadata.planIdentity, quote.planIdentity);

      await assert.rejects(
        () =>
          models.run(
            "seedance_2_5",
            { prompt: "quote consistency", duration: 5 },
            {
              userId: "u-plan-test-fail",
              planIdentity: "seedance_2_5:runway:image_to_video:9.9.9",
              sdkRunner: async () => ({ output: ["https://cdn.example.com/out.mp4"] }),
            }
          ),
        (err) => err.name === "ConfigIntegrityError" && err.message.includes("Execution plan configuration mismatch")
      );
    });

    it("provider isolation: resolving Google bindings returns binding directly without invoking Runway resolver", () => {
      const googleBinding = {
        modelId: "nanobana_pro",
        providerId: "google",
        providerModelId: "imagen-4-ultra",
        endpoint: "/v1beta/models/imagen-4-ultra:generate",
      };

      const resolved = resolveProviderRoute("google", googleBinding, { prompt: "Test isolation" });
      assert.strictEqual(resolved, googleBinding);
      assert.strictEqual(resolved.providerId, "google");
    });

    it("requesting a Model under a provider with no eligible binding throws typed NoEligibleBindingError", () => {
      assert.throws(
        () => resolveBindingForTest("seedance_2_5", "google"),
        (err) => err instanceof NoEligibleBindingError && err.code === "NO_ELIGIBLE_BINDING" && err.modelId === "seedance_2_5"
      );
    });
  });

  // ── 4. PROVIDER LEAKAGE, KNOB DEFENSE & CORE PURITY ───────────────────────
  describe("4. Provider Leakage Defense, Knob Blocking & Core Purity", () => {
    it("rejects caller passing provider-specific parameter names and ignores provider knobs in options", async () => {
      await assert.rejects(
        () =>
          models.run(
            "nanobana_pro",
            { prompt: "Negative test", imageSize: "medium" },
            { userId: "user-test" }
          ),
        (err) => err?.code === "UNKNOWN_PARAMETER" || err?.name === "UnknownParameterError"
      );

      let executedProvider = null;
      await models.run(
        "nano_banana_2_1",
        { prompt: "Override attempt", resolution: "1k" },
        {
          userId: "user-test",
          provider: "google",
          providerId: "google",
          bindingId: "nano_banana_2_1.google",
          forceProvider: "google",
          sdkRunner: async ({ binding }) => {
            executedProvider = binding.providerId;
            return { images: [{ url: "https://v3.fal.media/files/ok.png" }] };
          },
        }
      );
      assert.strictEqual(executedProvider, "fal");
    });

    it("mutating model.capabilities does NOT affect route resolution (passive documentation)", () => {
      const model = getModel("seedance_2_5");
      const originalCaps = { ...model.capabilities };
      try {
        model.capabilities = { prompt: false, input_image: false };
        const plan = resolveExecutionPlan("seedance_2_5", {
          prompt: "test capabilities independence",
          input_image: "https://cdn.example.com/photo.png",
        });
        assert.strictEqual(plan.route.id, "image_to_video");
        assert.strictEqual(plan.route.providerId, "runway");
      } finally {
        model.capabilities = originalCaps;
      }
    });

    it("every registered model declares a valid domain, zero operation taxonomy in capabilities, and clean frontend DTOs", () => {
      const catalog = models.getCatalog({ includeSystem: true });
      assert.ok(catalog.length >= 50, `Expected at least 50 models in catalog, got ${catalog.length}`);

      const validDomains = new Set(["image", "video", "llm", "upscale", "remove_background"]);
      for (const entry of catalog) {
        assert.ok(validDomains.has(entry.domain), `Invalid domain "${entry.domain}" on ${entry.modelId}`);
        assert.strictEqual(entry.providerId, undefined);
        assert.strictEqual(entry.providerModelId, undefined);
        assert.strictEqual(entry.bindingId, undefined);
        assert.strictEqual(entry.endpoint, undefined);
        assert.strictEqual(entry.routeId, undefined);
        assert.strictEqual(entry.routes, undefined);
        assert.strictEqual(entry.operations, undefined);
        assert.strictEqual(entry.capabilities, undefined);
        assert.strictEqual(entry.canonicalInputs, undefined);
        assert.ok(entry.parameters && typeof entry.parameters === "object");
        for (const [pName, pDef] of Object.entries(entry.parameters)) {
          assert.strictEqual(pDef.providerField, undefined, `Parameter ${pName} in ${entry.id} leaked providerField`);
        }
      }

      const { models: loadedModels, providers } = getRegistry();
      assert.deepStrictEqual([...providers.keys()].sort(), ["fal", "google", "higgsfield", "ltx", "runway"]);

      const forbiddenOps = new Set(["text_to_image", "image_to_image", "image_to_video", "text_to_video", "video_to_video", "edit", "inpaint", "upscale"]);
      for (const [modelId, model] of loadedModels.entries()) {
        for (const capKey of Object.keys(model.capabilities || {})) {
          assert.strictEqual(forbiddenOps.has(capKey), false, `Model "${modelId}" leaked operation taxonomy "${capKey}"`);
        }
      }
    });

    it("No provider leakage across generation layer and zero hardcoded provider/model branches in Models core", () => {
      function scanDir(dir) {
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
          d.isDirectory() ? scanDir(path.join(dir, d.name)) : [path.join(dir, d.name)]
        );
      }

      const genFiles = scanDir(path.join(apiRoot, "src", "systems", "generation")).filter((f) => f.endsWith(".js"));
      const leakagePatterns = [/\bproviderId\b/, /\bbindingId\b/, /\bforceProvider\b/, /\bfallbackProvider\b/, /\bpreferredProvider\b/];
      for (const file of genFiles) {
        const code = fs.readFileSync(file, "utf8");
        for (const pattern of leakagePatterns) {
          assert.strictEqual(pattern.test(code), false, `File ${path.relative(apiRoot, file)} leaks provider abstraction: ${pattern}`);
        }
      }

      const coreFiles = [
        "src/systems/models/public/tools.js",
        "src/systems/models/internal/execution/modelRunner.js",
        "src/systems/models/internal/pricing/pricingEngine.js",
        "src/systems/models/internal/registry/bindingResolver.js",
        "src/systems/models/internal/schema/schemaValidator.js",
      ];
      for (const relPath of coreFiles) {
        const content = fs.readFileSync(path.resolve(relPath), "utf8");
        assert.strictEqual(content.includes("inferOperation"), false);
        assert.strictEqual(/if\s*\(\s*(?:model|provider)\s*===/i.test(content), false);
        assert.strictEqual(/switch\s*\(\s*(?:model|provider)\s*\)/i.test(content), false);
        assert.strictEqual(/\bmodel\.(?:family|modelFamily)\b/i.test(content), false);
      }
    });

    it("HTTP router POST /:key/estimate calculates price without operation parameter or provider leak", async () => {
      const modelsRouter = (await import("#models/api")).default;
      const routeLayer = modelsRouter.stack.find(
        (layer) => layer.route && layer.route.path === "/:key/estimate" && layer.route.methods.post
      );
      assert.ok(routeLayer);

      let statusCode = 200;
      let sentData = null;
      let forwardedErr = null;
      const mockReq = {
        params: { key: "nano_banana_2_1" },
        body: { input: { prompt: "sunset over city", resolution: "2k" } },
      };
      const mockRes = {
        status: (code) => {
          statusCode = code;
          return mockRes;
        },
        json: (data) => {
          sentData = data;
          return mockRes;
        },
      };

      await routeLayer.route.stack[0].handle(mockReq, mockRes, (err) => {
        forwardedErr = err;
      });
      assert.strictEqual(forwardedErr, null);
      assert.strictEqual(statusCode, 200);
      assert.strictEqual(sentData.data.model, "nano_banana_2_1");
      assert.strictEqual(sentData.data.credits, 18);
      assert.strictEqual(sentData.data.currency, "credits");
      assert.strictEqual(sentData.data.pricing_version, "fixed_retail");
      assert.strictEqual(sentData.data.manifest_version, "1.0.0");
      assert.strictEqual(sentData.data.normalized_input.resolution, "2k");
      assert.strictEqual(sentData.data.planIdentity, undefined);
    });
  });

  // ── 5. PARAMETER VALIDATION & STATIC DEDUPLICATION INVARIANTS ─────────────
  describe("5. Parameter Validation & Static Deduplication Invariants", () => {
    it("validates enum boundaries and rejects unknown/invalid inputs across Runway, Google, and LTX models", () => {
      // nanobana_pro (Google)
      assert.throws(
        () => models.validateModelInputs("nanobana_pro", { prompt: "test", resolution: "8k" }),
        (err) => err instanceof models.ValidationError
      );
      assert.throws(
        () => models.validateModelInputs("nanobana_pro", { prompt: "test", aspect_ratio: "100:1" }),
        (err) => err.code === "INVALID_ENUM_VALUE"
      );

      // gpt_image_2 (Runway)
      for (const q of ["low", "medium", "high"]) {
        assert.strictEqual(models.validateModelInputs("gpt_image_2", { prompt: "test", quality: q }).quality, q);
      }
      assert.throws(
        () => models.validateModelInputs("gpt_image_2", { prompt: "test", quality: "hd" }),
        (err) => err?.code === "INVALID_ENUM_VALUE"
      );
      assert.throws(
        () => models.validateModelInputs("gpt_image_2", { prompt: "test", seed: 12345 }),
        (err) => err?.code === "UNKNOWN_PARAMETER"
      );

      // seedance_2_5 (Runway)
      assert.throws(
        () => models.validateModelInputs("seedance_2_5", { prompt: "test", unknown_random_prop: "invalid" }),
        (err) => err?.code === "UNKNOWN_PARAMETER"
      );
    });

    it("Static Architectural Deduplication Test: rejects route that duplicates common parameters", () => {
      const modelsInternalRoot = path.join(apiRoot, "src/systems/models/internal");
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "models-dedup-test-"));
      try {
        fs.cpSync(path.join(modelsInternalRoot, "providers"), path.join(tmpRoot, "providers"), { recursive: true });
        fs.cpSync(
          path.join(modelsInternalRoot, "manifests", "seedance_2_5"),
          path.join(tmpRoot, "manifests", "seedance_2_5"),
          { recursive: true }
        );

        const tmpBindingPath = path.join(tmpRoot, "manifests", "seedance_2_5", "bindings", "runway.json");
        const duplicateBinding = JSON.parse(fs.readFileSync(tmpBindingPath, "utf8"));
        duplicateBinding.operations[0].parameterMap = {
          prompt: { providerField: "promptText" },
        };
        fs.writeFileSync(tmpBindingPath, JSON.stringify(duplicateBinding, null, 2), "utf8");

        assert.throws(
          () => models.initRegistry({ rootDir: tmpRoot, forceReload: true }),
          (err) =>
            err.name === "ConfigIntegrityError" &&
            err.message.includes("Architectural Duplication Invariant Violated") &&
            err.message.includes("prompt")
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        models.initRegistry({ forceReload: true });
      }
    });

    it("Every active model has exactly one active binding, zero WaveSpeed bindings, and all canonicalInputs mapped", () => {
      const { models: loadedModels } = getRegistry();
      for (const [modelId, model] of loadedModels.entries()) {
        const bindings = getModelBindings(modelId);
        const active = bindings.filter((b) => b.status === "active");
        assert.strictEqual(active.length, 1, `Model "${modelId}" must have exactly 1 active binding`);
        assert.strictEqual(
          bindings.some((b) => b.providerId === "wavespeed"),
          false,
          `Model "${modelId}" must not retain any wavespeed binding`
        );

        const activeBinding = active[0];
        if (!activeBinding.customAdapter) {
          const mapped = { ...(activeBinding.parameters || {}), ...(activeBinding.parameterMap || {}) };
          const passthrough = new Set(activeBinding.passthroughParameters || []);
          for (const key of Object.keys(model.canonicalInputs || {})) {
            assert.ok(
              key in mapped || passthrough.has(key),
              `Model "${modelId}" (${activeBinding.providerId}) declares canonicalInput "${key}" without mapping/passthrough`
            );
          }
        }
      }
    });

    it("InMemoryIdempotencyStore bounds cache size via expired pruning and FIFO eviction", async () => {
      const store = new InMemoryIdempotencyStore({ maxEntries: 3 });
      await store.set("k1", { v: 1 }, { ttlSeconds: 0.001 });
      await store.set("k2", { v: 2 }, { ttlSeconds: 60 });
      await store.set("k3", { v: 3 }, { ttlSeconds: 60 });

      // Wait briefly so k1 expires, then inserting k4 prunes k1 without evicting k2/k3
      await new Promise((r) => setTimeout(r, 10));
      await store.set("k4", { v: 4 }, { ttlSeconds: 60 });
      assert.strictEqual(store.cache.size, 3);
      assert.strictEqual(await store.get("k1"), null);
      assert.deepStrictEqual(await store.get("k2"), { v: 2 });

      // Inserting k5 when all 3 entries are unexpired evicts oldest (k2)
      await store.set("k5", { v: 5 }, { ttlSeconds: 60 });
      assert.strictEqual(store.cache.size, 3);
      assert.strictEqual(await store.get("k2"), null);
      assert.deepStrictEqual(await store.get("k5"), { v: 5 });
    });

    it("LTX runner passes an AbortSignal timeout on poll requests and does not mutate binding.operations", async () => {
      const ops = [
        { id: "low_prio", priority: 2, endpoint: "/v1/t2v", statusEndpoint: "/v1/jobs/:id", when: { input_image: "absent" } },
        { id: "high_prio", priority: 1, endpoint: "/v1/i2v", statusEndpoint: "/v1/jobs/:id", when: { input_image: "present" } },
      ];
      const binding = {
        modelId: "ltx_test",
        providerModelId: "ltx-2.3-fast",
        operations: ops,
        parameterMap: { prompt: { providerField: "prompt" } },
        pollingConfig: { pollInterval: 0.01, initialPollDelayMs: 1, timeout: 5 },
      };

      const pollSignals = [];
      let callCount = 0;
      const mockFetch = async (_url, init) => {
        callCount += 1;
        if (callCount === 1) {
          return { ok: true, status: 202, text: async () => JSON.stringify({ id: "job-ltx-1" }) };
        }
        pollSignals.push(init?.signal);
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: "completed", result: { video_url: "https://cdn.example.com/v.mp4" } }),
        };
      };

      const res = await runLtx({
        provider: { baseUrl: "https://api.ltx.io" },
        binding,
        payload: { prompt: "ocean" },
        credential: "test-key",
        options: { fetchFn: mockFetch, sleeper: async () => {} },
      });

      assert.strictEqual(res.status, "completed");
      assert.strictEqual(ops[0].id, "low_prio", "binding.operations must not be mutated in place");
      assert.strictEqual(pollSignals.length, 1);
      assert.ok(pollSignals[0] instanceof AbortSignal, "LTX poll fetch must pass an AbortSignal timeout");
    });

    it("reloadRegistry() invalidates getModelConfig() cache", () => {
      const beforeReload = models.getModelConfig();
      models.reloadRegistry();
      const afterReload = models.getModelConfig();
      assert.notStrictEqual(beforeReload, afterReload, "getModelConfig() must return a fresh object after reloadRegistry()");
    });
  });

  // ── 6. 3-AXIS MODEL CATALOG TAXONOMY & REGISTRY FAIL-FAST INVARIANTS ──────
  describe("6. 3-Axis Model Catalog Taxonomy & Registry Fail-Fast Invariants", () => {
    function createTempRegistryRoot(modelOverrides = {}) {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "models-taxonomy-test-"));
      const providersDir = path.join(tmpRoot, "providers");
      const modelDir = path.join(tmpRoot, "manifests", "synthetic_model");
      const bindingsDir = path.join(modelDir, "bindings");
      fs.mkdirSync(providersDir, { recursive: true });
      fs.mkdirSync(bindingsDir, { recursive: true });

      fs.writeFileSync(
        path.join(providersDir, "mock.json"),
        JSON.stringify({ id: "mock", displayName: "Mock Provider", status: "active" }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(modelDir, "model.json"),
        JSON.stringify({
          id: "synthetic_model",
          displayName: "Synthetic Model",
          domain: "image",
          tasks: ["image_generation"],
          status: "active",
          canonicalInputs: {
            prompt: { type: "string", required: true },
          },
          retailPricing: { type: "flat", credits: 5 },
          ...modelOverrides,
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(bindingsDir, "mock.json"),
        JSON.stringify({
          providerId: "mock",
          providerModelId: "mock/synthetic",
          status: "active",
          priority: 1,
          parameterMap: { prompt: { providerField: "prompt" } },
          outputMap: { images: "images" },
        }),
        "utf8"
      );
      return tmpRoot;
    }

    it("initRegistry fail-fast rejects unknown/invalid tasks and invalid badges with ConfigIntegrityError", () => {
      const invalidCases = [
        { overrides: { tasks: ["frontend_studio_tab"] }, expectedMsg: /invalid or unknown task/i },
        { overrides: { tasks: [] }, expectedMsg: /non-empty array/i },
        { overrides: { tasks: "image_generation" }, expectedMsg: /non-empty array/i },
        { overrides: { badge: "SUPER_VIP" }, expectedMsg: /unknown badge/i },
        { overrides: { badge: 42 }, expectedMsg: /non-string badge/i },
      ];

      for (const { overrides, expectedMsg } of invalidCases) {
        const tmpRoot = createTempRegistryRoot(overrides);
        try {
          assert.throws(
            () => initRegistry({ rootDir: tmpRoot, forceReload: true }),
            (err) => err instanceof ConfigIntegrityError && expectedMsg.test(err.message),
            `Expected ConfigIntegrityError for overrides ${JSON.stringify(overrides)}`
          );
        } finally {
          fs.rmSync(tmpRoot, { recursive: true, force: true });
          initRegistry({ forceReload: true });
        }
      }

      // Valid lowercase badge normalizes to uppercase and omitted tasks fall back safely from domain
      const validTmp = createTempRegistryRoot({ tasks: undefined, badge: "  pro  " });
      try {
        const reg = initRegistry({ rootDir: validTmp, forceReload: true });
        const synthetic = reg.models.get("synthetic_model");
        assert.deepStrictEqual(synthetic.tasks, ["image_generation"]);
        assert.strictEqual(synthetic.badge, "PRO");
      } finally {
        fs.rmSync(validTmp, { recursive: true, force: true });
        initRegistry({ forceReload: true });
      }
    });

    it("all 102 registered manifests expose valid closed-vocabulary tasks, normalized badges, and zero provider/capability leaks", () => {
      const fullCatalog = models.getCatalog({ includeSystem: true });
      assert.strictEqual(fullCatalog.length, 102, `Expected all 102 manifests in full catalog, got ${fullCatalog.length}`);

      for (const entry of fullCatalog) {
        assert.ok(Array.isArray(entry.tasks) && entry.tasks.length > 0, `${entry.id} must declare non-empty tasks`);
        for (const t of entry.tasks) {
          assert.ok(ALLOWED_MODEL_TASKS.has(t), `${entry.id} has disallowed task "${t}"`);
        }
        if (entry.badge !== null) {
          assert.ok(ALLOWED_MODEL_BADGES.has(entry.badge), `${entry.id} has non-normalized badge "${entry.badge}"`);
        }
        assert.ok(entry.modalities && Array.isArray(entry.modalities.input) && Array.isArray(entry.modalities.output));
        assert.ok(Array.isArray(entry.requiredInputs));
        assert.strictEqual(entry.capabilities, undefined);
        assert.strictEqual(entry.activeProviders, undefined);
        assert.strictEqual(entry.providers, undefined);
      }
    });

    it("getCatalog({ task }) cleanly separates video_upscale, cinema_studio, and video_generation without cross-contamination", () => {
      const videoUpscale = models.getCatalog({ task: "video_upscale" });
      const cinemaStudio = models.getCatalog({ task: "cinema_studio" });
      const videoGen = models.getCatalog({ task: "video_generation" });

      const upscaleIds = new Set(videoUpscale.map((m) => m.id));
      const cinemaIds = new Set(cinemaStudio.map((m) => m.id));
      const videoGenIds = new Set(videoGen.map((m) => m.id));

      assert.ok(upscaleIds.size >= 5, "Expected video_upscale models");
      assert.ok(upscaleIds.has("topaz_upscale_video_creative"));
      assert.ok(upscaleIds.has("magnific_video_upscaler_creative"));
      assert.ok(upscaleIds.has("runway_enhance_frame_rate"));

      assert.deepStrictEqual([...cinemaIds], ["cinema_studio_4"]);
      assert.ok(videoGenIds.has("kling_3_0_pro"));
      assert.ok(videoGenIds.has("runway_gen4_turbo"));

      for (const id of upscaleIds) {
        assert.strictEqual(videoGenIds.has(id), false, `video_upscale model "${id}" must not leak into video_generation`);
        assert.strictEqual(cinemaIds.has(id), false, `video_upscale model "${id}" must not leak into cinema_studio`);
      }
      for (const id of cinemaIds) {
        assert.strictEqual(videoGenIds.has(id), false, `cinema_studio model "${id}" must not leak into video_generation`);
      }
    });

    it("auto-derives accurate modalities (input/output) and requiredInputs across catalog entries", () => {
      const catalog = models.getCatalog();
      const byId = new Map(catalog.map((m) => [m.id, m]));

      const kling = byId.get("kling_3_0_pro");
      assert.ok(kling, "Expected kling_3_0_pro in public catalog");
      assert.deepStrictEqual(kling.modalities.output, ["video", "audio"]);
      assert.ok(kling.modalities.input.includes("text"));
      assert.ok(kling.modalities.input.includes("image"));
      assert.ok(kling.requiredInputs.includes("prompt"));

      const runwayTurbo = byId.get("runway_gen4_turbo");
      assert.ok(runwayTurbo, "Expected runway_gen4_turbo in public catalog");
      assert.ok(runwayTurbo.requiredInputs.includes("input_image"));
      assert.deepStrictEqual(runwayTurbo.modalities.output, ["video"]);

      const topazVideo = byId.get("topaz_upscale_video_creative");
      assert.ok(topazVideo, "Expected topaz_upscale_video_creative in public catalog");
      assert.deepStrictEqual([...topazVideo.modalities.input].sort(), ["text", "video"]);
      assert.deepStrictEqual(topazVideo.modalities.output, ["video"]);
      assert.ok(topazVideo.requiredInputs.includes("input_video"));
      assert.strictEqual(topazVideo.badge, "PRO");
      assert.ok(typeof topazVideo.defaultCost === "number" && topazVideo.defaultCost > 0);

      const cinema = byId.get("cinema_studio_4");
      assert.ok(cinema, "Expected cinema_studio_4 in public catalog");
      assert.strictEqual(cinema.badge, "PRO");
      assert.ok(typeof cinema.defaultCost === "number" && cinema.defaultCost > 0);

      // reference_video modality check (runway_act_two)
      const actTwo = byId.get("runway_act_two");
      assert.ok(actTwo, "Expected runway_act_two in public catalog");
      assert.ok(
        actTwo.modalities.input.includes("video"),
        "reference_video parameter must cause modalities.input to include 'video'"
      );
      const actTwoSchema = models.getModelSchema("runway_act_two");
      assert.ok(actTwoSchema.modalities.input.includes("video"));
      assert.ok(actTwoSchema.requiredInputs.includes("reference_video"));
    });
  });

  // ── 7. MODEL LIFECYCLE, ELIGIBILITY OPTIONS, CONDITIONAL RULES & SCHEMA HARDENING ─
  describe("7. Model Lifecycle, Eligibility Options, Conditional Rules & Schema Hardening", () => {
    function createLifecycleTempRoot(modelOverrides = {}) {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "models-lifecycle-test-"));
      const providersDir = path.join(tmpRoot, "providers");
      const modelDir = path.join(tmpRoot, "manifests", "lifecycle_model");
      const bindingsDir = path.join(modelDir, "bindings");
      fs.mkdirSync(providersDir, { recursive: true });
      fs.mkdirSync(bindingsDir, { recursive: true });

      fs.writeFileSync(
        path.join(providersDir, "mock.json"),
        JSON.stringify({ id: "mock", displayName: "Mock Provider", status: "active" }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(modelDir, "model.json"),
        JSON.stringify({
          id: "lifecycle_model",
          displayName: "Lifecycle Test Model",
          domain: "image",
          tasks: ["image_generation"],
          status: "active",
          canonicalInputs: {
            prompt: { type: "string", required: true },
          },
          retailPricing: { type: "flat", credits: 5 },
          ...modelOverrides,
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(bindingsDir, "mock.json"),
        JSON.stringify({
          providerId: "mock",
          providerModelId: "mock/lifecycle",
          status: "active",
          priority: 1,
          parameterMap: { prompt: { providerField: "prompt" } },
          outputMap: { images: "images" },
        }),
        "utf8"
      );
      return tmpRoot;
    }

    it("enforces ALLOWED_MODEL_STATUSES in initRegistry and blocks maintenance/disabled models in validateModelInputs and modelRunner", async () => {
      assert.deepStrictEqual(
        [...ALLOWED_MODEL_STATUSES].sort(),
        ["active", "beta", "deprecated", "disabled", "maintenance"]
      );

      // Unknown status fails fast with ConfigIntegrityError
      const badStatusRoot = createLifecycleTempRoot({ status: "offline" });
      try {
        assert.throws(
          () => initRegistry({ rootDir: badStatusRoot, forceReload: true }),
          (err) => err instanceof ConfigIntegrityError && /invalid or unknown status/i.test(err.message)
        );
      } finally {
        fs.rmSync(badStatusRoot, { recursive: true, force: true });
        initRegistry({ forceReload: true });
      }

      // Empty replacedBy fails fast with ConfigIntegrityError
      const badReplaceRoot = createLifecycleTempRoot({ status: "deprecated", replacedBy: "   " });
      try {
        assert.throws(
          () => initRegistry({ rootDir: badReplaceRoot, forceReload: true }),
          (err) => err instanceof ConfigIntegrityError && /replacedBy/i.test(err.message)
        );
      } finally {
        fs.rmSync(badReplaceRoot, { recursive: true, force: true });
        initRegistry({ forceReload: true });
      }

      // maintenance and disabled models are rejected by validateModelInputs({ allowInactive: false }) and modelRunner.run()
      for (const blockedStatus of ["maintenance", "disabled"]) {
        const tmpRoot = createLifecycleTempRoot({
          status: blockedStatus,
          replacedBy: "nano_banana_2_1",
          maintenanceMessage: "Scheduled upgrade",
        });
        try {
          initRegistry({ rootDir: tmpRoot, forceReload: true });

          assert.throws(
            () => models.validateModelInputs("lifecycle_model", { prompt: "hi" }, { allowInactive: false }),
            (err) =>
              err instanceof models.ModelsValidationError &&
              err.message.includes(blockedStatus) &&
              err.message.includes("nano_banana_2_1")
          );

          await assert.rejects(
            () =>
              models.run(
                "lifecycle_model",
                { prompt: "hi" },
                {
                  userId: "u-lifecycle",
                  sdkRunner: async () => ({ images: [{ url: "https://cdn.example.com/should-not-run.png" }] }),
                }
              ),
            (err) =>
              err instanceof models.ModelsValidationError &&
              err.message.includes(blockedStatus) &&
              err.message.includes("nano_banana_2_1")
          );
        } finally {
          fs.rmSync(tmpRoot, { recursive: true, force: true });
          initRegistry({ forceReload: true });
        }
      }

      // deprecated model is rejected when allowInactive: false with replacedBy hint
      const depRoot = createLifecycleTempRoot({ status: "deprecated", replacedBy: "nano_banana_2_1" });
      try {
        initRegistry({ rootDir: depRoot, forceReload: true });
        assert.throws(
          () => models.validateModelInputs("lifecycle_model", { prompt: "hi" }, { allowInactive: false }),
          (err) => err instanceof models.ModelsValidationError && err.message.includes("nano_banana_2_1")
        );
      } finally {
        fs.rmSync(depRoot, { recursive: true, force: true });
        initRegistry({ forceReload: true });
      }
    });

    it("validateModelInputs enforces allowSystemOnly, allowedTasks, and allowedDomains eligibility options", () => {
      // allowSystemOnly: false rejects internal LLM model gemini_2_0_flash
      assert.throws(
        () =>
          models.validateModelInputs(
            "gemini_2_0_flash",
            { prompt: "hello" },
            { allowSystemOnly: false }
          ),
        (err) => err instanceof models.ModelsNotFoundError && err.statusCode === 404
      );

      // allowedTasks: ["video_generation"] rejects video_upscale and cinema_studio models
      for (const crossTaskModel of ["topaz_upscale_video_creative", "cinema_studio_4"]) {
        assert.throws(
          () =>
            models.validateModelInputs(
              crossTaskModel,
              { prompt: "cinematic shot", input_video: "https://cdn.example.com/v.mp4" },
              { allowedTasks: ["video_generation"] }
            ),
          (err) => err instanceof models.ModelsValidationError && err.code === "MODEL_TASK_MISMATCH"
        );
      }

      // allowedTasks: ["video_generation"] accepts a real video_generation model
      const okVideo = models.validateModelInputs(
        "kling_3_0_pro",
        { prompt: "Ocean waves at sunrise", duration: 5 },
        { allowSystemOnly: false, allowInactive: false, allowedTasks: ["video_generation"] }
      );
      assert.strictEqual(okVideo.prompt, "Ocean waves at sunrise");

      // allowedDomains rejects mismatched domain
      assert.throws(
        () =>
          models.validateModelInputs(
            "kling_3_0_pro",
            { prompt: "Ocean waves" },
            { allowedDomains: ["image"] }
          ),
        (err) => err instanceof models.ModelsValidationError && err.code === "MODEL_DOMAIN_MISMATCH"
      );
    });

    it("enforces conditionalRules (require, anyOf, forbid) and schemaValidator numeric min/max & array checks end-to-end", () => {
      // 1. Auto-injected last_frame -> require: ["input_image"] wired end-to-end via validateModelInputs
      assert.throws(
        () =>
          models.validateModelInputs("kling_3_0_pro", {
            prompt: "Morph to sunset",
            last_frame: "https://cdn.example.com/end.png",
          }),
        (err) => err instanceof ValidationError && /input_image/.test(err.message)
      );
      const validFirstLast = models.validateModelInputs("kling_3_0_pro", {
        prompt: "Morph to sunset",
        input_image: "https://cdn.example.com/start.png",
        last_frame: "https://cdn.example.com/end.png",
      });
      assert.strictEqual(validFirstLast.input_image, "https://cdn.example.com/start.png");
      assert.strictEqual(validFirstLast.last_frame, "https://cdn.example.com/end.png");

      // 2. Direct conditionalRules (require, anyOf, forbid) via validateCanonicalInput
      const contract = {
        parameters: {
          mode: { type: "string", values: ["standard", "deterministic"] },
          input_image: { type: "string" },
          input_video: { type: "string" },
          mask: { type: "string" },
          seed: { type: "number", min: 0, max: 1000 },
          tags: { type: "array", min: 1, max: 3 },
        },
        rules: [
          { if: { always: true }, then: { anyOf: ["input_image", "input_video"] } },
          { if: { param: "mask", exists: true }, then: { require: ["input_image"] } },
          { if: { param: "mode", eq: "deterministic" }, then: { forbid: ["mask"] } },
        ],
      };

      // anyOf fails when neither input_image nor input_video provided
      assert.throws(
        () => validateCanonicalInput(contract, { mode: "standard" }),
        (err) => err instanceof ValidationError && /at least one of \[input_image, input_video\]/i.test(err.message)
      );

      // require fails when mask provided without input_image (even if input_video satisfies anyOf)
      assert.throws(
        () => validateCanonicalInput(contract, { input_video: "https://cdn.example.com/v.mp4", mask: "https://cdn.example.com/m.png" }),
        (err) => err instanceof ValidationError && /"input_image" is required/i.test(err.message)
      );

      // forbid fails when mode === "deterministic" and mask is supplied
      assert.throws(
        () =>
          validateCanonicalInput(contract, {
            mode: "deterministic",
            input_image: "https://cdn.example.com/i.png",
            mask: "https://cdn.example.com/m.png",
          }),
        (err) => err instanceof ValidationError && /"mask" is forbidden/i.test(err.message)
      );

      // Numeric finite check + min/max bounds
      assert.throws(
        () => validateCanonicalInput(contract, { input_image: "https://cdn.example.com/i.png", seed: "abc" }),
        (err) => err instanceof ValidationError && /finite number/i.test(err.message)
      );
      assert.throws(
        () => validateCanonicalInput(contract, { input_image: "https://cdn.example.com/i.png", seed: -1 }),
        (err) => err instanceof ValidationError && /at least 0/i.test(err.message)
      );
      assert.throws(
        () => validateCanonicalInput(contract, { input_image: "https://cdn.example.com/i.png", seed: 1001 }),
        (err) => err instanceof ValidationError && /at most 1000/i.test(err.message)
      );

      // Array type + min/max length bounds
      assert.throws(
        () => validateCanonicalInput(contract, { input_image: "https://cdn.example.com/i.png", tags: "not-an-array" }),
        (err) => err instanceof ValidationError && /must be an array/i.test(err.message)
      );
      assert.throws(
        () => validateCanonicalInput(contract, { input_image: "https://cdn.example.com/i.png", tags: [] }),
        (err) => err instanceof ValidationError && /at least 1 item/i.test(err.message)
      );
      assert.throws(
        () => validateCanonicalInput(contract, { input_image: "https://cdn.example.com/i.png", tags: ["a", "b", "c", "d"] }),
        (err) => err instanceof ValidationError && /at most 3 items/i.test(err.message)
      );

      // Valid input passes with numeric coercion
      const valid = validateCanonicalInput(contract, {
        mode: "standard",
        input_image: "https://cdn.example.com/i.png",
        seed: "42",
        tags: ["cinematic", "noir"],
      });
      assert.strictEqual(valid.seed, 42);
      assert.deepStrictEqual(valid.tags, ["cinematic", "noir"]);
    });
  });
});
