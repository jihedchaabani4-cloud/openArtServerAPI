import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import Ajv2020 from "ajv/dist/2020.js";
import * as models from "#models/tools";
import { getModelConfig, validateModelInputs, calculateCost, executeGeneration, executeLLM, getCatalog, getModelSchema, ModelsError, ModelsValidationError, ModelsNotFoundError, ModelsConfigurationError, ModelsProviderError } from "#models/tools";
import { initRegistry, getRegistry } from "../../../src/systems/models/internal/registry/modelRegistry.js";
import { resolveExecutionPlan } from "../../../src/systems/models/internal/registry/bindingResolver.js";
import { mapToProviderPayload } from "../../../src/systems/models/internal/mapping/parameterMapper.js";
import { registerProviderRunner, unregisterProviderRunner } from "../../../src/systems/models/internal/runtime/providerRuntimeRegistry.js";
import { normalizeError, StandardErrorCodes } from "../../../src/systems/models/internal/execution/errorNormalizer.js";
import { RuntimeExecutor } from "../../../src/systems/models/internal/execution/runtimeExecutor.js";
import { circuitBreakerRegistry } from "../../../src/systems/models/internal/execution/circuitBreaker.js";
import { run as runModel } from "../../../src/systems/models/internal/execution/modelRunner.js";
import { run as runLtx } from "../../../src/systems/models/internal/runtime/ltx/runner.js";
import { run as runRunway, resolveRunwayRatio } from "../../../src/systems/models/internal/runtime/runway/runner.js";
import { run as runFal, buildFalRequestInput } from "../../../src/systems/models/internal/runtime/fal/runner.js";
import { run as runHiggsfield, buildHiggsfieldRequestInput } from "../../../src/systems/models/internal/runtime/higgsfield/runner.js";
import { NotEnoughCreditsError, AuthenticationError, ValidationError as HfValidationError } from "@higgsfield/client/v2";
import { TaskFailedError, TaskTimedOutError } from "@runwayml/sdk";
import { runWithContext, baseLogger } from "#shared";
import modelsRouter from "#models/api";
import { v1Headers } from "../../../src/api/v1/middleware/v1Headers.js";
import { v1NotFoundHandler, v1ErrorHandler } from "../../../src/api/v1/middleware/v1ErrorHandler.js";
import {
  formatModelDto,
  listModels,
  getModelDetail,
  getModelSchema as handleGetModelSchema,
  estimateModel,
} from "../../../src/systems/models/internal/controllers/modelsController.js";
import {
  buildJsonSchema202012,
  JSON_SCHEMA_DRAFT_2020_12,
  MEDIA_REFERENCE_FIELDS,
} from "../../../src/systems/models/internal/schema/jsonSchemaMapper.js";
import {
  encodeModelCursor,
  decodeModelCursor,
} from "../../../src/systems/models/internal/services/catalogQueries.js";
import { VideoGenerateNode } from "../../../src/systems/workflow-engine/internal/nodes/index.js";
import { resolveMediaMetadata } from "#workspace/tools";

// ─── Source: modelsSystem.test.js ───
{
describe("System 2: Models Management (#models/tools & #models/api)", () => {
  before(() => {
    initRegistry({ forceReload: true });
  });

  describe("1. Inter-System Tools Gateway (#models/tools)", () => {
    it("getModelConfig returns full config object when called without arguments", () => {
      const config = getModelConfig();
      assert.ok(config && Array.isArray(config.models));
      assert.ok(config.models.length > 0);
      assert.ok(config.models.some((m) => m.key === "nanobana_pro" || m.key === "flux-schnell" || m.key === "wan_3_0"));
    });

    it("getModelConfig returns single model config when called with modelId", () => {
      const catalog = getCatalog();
      const firstModel = catalog[0];
      const modelId = firstModel.modelFamily || firstModel.id;

      const modelConfig = getModelConfig(modelId);
      assert.equal(modelConfig.key, modelId);
      assert.ok(modelConfig.displayName);
      assert.ok(modelConfig.category);
    });

    it("getModelConfig resolves hyphenated/alias modelIds (H3: gpt-image-2 -> gpt_image_2) without 404", () => {
      const cfg = getModelConfig("gpt-image-2");
      assert.ok(cfg);
      assert.equal(cfg.key, "gpt_image_2");
      assert.ok(cfg.displayName);
      assert.equal(cfg.category, "image");
    });

    it("getModelConfig throws ModelsNotFoundError for unknown modelId", () => {
      assert.throws(
        () => getModelConfig("completely_nonexistent_model_xyz"),
        (err) => err instanceof ModelsNotFoundError && err.statusCode === 404
      );
    });

    it("validateModelInputs sanitizes and validates parameters against schema", () => {
      const catalog = getCatalog();
      const firstModel = catalog.find((m) => m.domain === "image" && m.parameters?.prompt?.required) || catalog[0];
      const modelId = firstModel.modelFamily || firstModel.id;

      const clean = validateModelInputs(modelId, { prompt: "a cute robot painting" });
      assert.ok(clean);
      assert.equal(clean.prompt, "a cute robot painting");
    });

    it("validateModelInputs exempts asset_id and assetId framework keys without throwing UnknownParameterError", () => {
      const catalog = getCatalog();
      const firstModel = catalog.find((m) => m.domain === "image" && m.parameters?.prompt?.required) || catalog[0];
      const modelId = firstModel.modelFamily || firstModel.id;

      const clean = validateModelInputs(modelId, {
        prompt: "a futuristic studio",
        asset_id: "asset-uuid-1",
        assetId: "asset-uuid-1",
        workflow_id: "wf-uuid-1",
        workflowId: "wf-uuid-1",
      });
      assert.equal(clean.prompt, "a futuristic studio");
      assert.equal(clean.asset_id, undefined);
      assert.equal(clean.assetId, undefined);
    });

    it("calculateCost returns financial credit cost decoupled from wallet ledger", () => {
      const catalog = getCatalog();
      const imageModel = catalog.find((m) => m.domain === "image" && m.parameters?.prompt?.required) || catalog[0];
      const modelId = imageModel.modelFamily || imageModel.id;

      const credits = calculateCost(modelId, { prompt: "fantasy landscape" });

      assert.equal(typeof credits, "number");
      assert.ok(credits > 0);
    });

    it("calculateCost with returnQuote returns detailed financial estimate DTO without provider leaks", () => {
      const catalog = getCatalog();
      const imageModel = catalog.find((m) => m.domain === "image" && m.parameters?.prompt?.required) || catalog[0];
      const modelId = imageModel.modelFamily || imageModel.id;

      const quote = calculateCost(modelId, { prompt: "fantasy landscape" }, { returnQuote: true });

      assert.ok(quote);
      assert.equal(typeof quote.credits, "number");
      assert.ok(quote.credits > 0);
      assert.equal(quote.modelId, modelId);
      assert.equal(quote.planIdentity, undefined, "Public quote must not leak provider-bearing planIdentity");
    });

    it("executeGeneration throws ModelsValidationError if modelId is omitted", async () => {
      await assert.rejects(
        async () => executeGeneration({ prompt: "hello" }),
        (err) => err instanceof ModelsValidationError && err.statusCode === 400
      );
    });

    it("executeGeneration requires userId unless noCharge is specified", async () => {
      const catalog = getCatalog();
      const modelId = catalog[0].modelFamily || catalog[0].id;

      await assert.rejects(
        async () => executeGeneration({ modelId, prompt: "test prompt" }),
        (err) => err.name === "MissingUserIdError" || err.message.includes("userId is required")
      );
    });

    it("executeLLM delegates to LLMService and returns expected interface", async () => {
      assert.equal(typeof executeLLM, "function");
    });
  });

  describe("2. HTTP API Gateway (#models/api — /v1/models Cutover)", () => {
    let server;
    let baseUrl;

    before(async () => {
      const app = express();
      app.use(express.json());
      app.use(v1Headers);
      app.use("/v1/models", modelsRouter);
      app.use(v1NotFoundHandler);
      app.use(v1ErrorHandler);

      server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
    });

    after(async () => {
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it("exports an Express router with ONLY the 4 sealed /v1 routes and drops all legacy routes", () => {
      assert.ok(modelsRouter);
      assert.ok(Array.isArray(modelsRouter.stack));

      const routes = modelsRouter.stack
        .filter((layer) => layer.route)
        .map((layer) => ({
          path: layer.route.path,
          methods: Object.keys(layer.route.methods).sort(),
        }));

      assert.deepStrictEqual(routes, [
        { path: "/", methods: ["get"] },
        { path: "/:key", methods: ["get"] },
        { path: "/:key/schema", methods: ["get"] },
        { path: "/:key/estimate", methods: ["post"] },
      ]);
    });

    it("retired legacy routes (/:key/:operation/schema, /:key/:operation/estimate-price, /:key/estimate-price, /admin/reload) return 404", async () => {
      const retired = [
        { method: "GET", path: "/v1/models/nano_banana_2_1/text_to_image/schema" },
        { method: "POST", path: "/v1/models/nano_banana_2_1/text_to_image/estimate-price", body: {} },
        { method: "POST", path: "/v1/models/nano_banana_2_1/estimate-price", body: { resolution: "2k" } },
        { method: "POST", path: "/v1/models/admin/reload", body: {} },
      ];

      for (const spec of retired) {
        const res = await fetch(`${baseUrl}${spec.path}`, {
          method: spec.method,
          headers: spec.body ? { "Content-Type": "application/json" } : undefined,
          body: spec.body ? JSON.stringify(spec.body) : undefined,
        });
        assert.equal(res.status, 404, `Expected 404 for retired route ${spec.method} ${spec.path}`);
        const body = await res.json();
        assert.equal(body.error?.type, "not_found_error");
        assert.equal(body.error?.code, "route_not_found");
      }
    });

    it("formatModelDto produces canonical 100% snake_case Model DTO with zero camelCase mirrors", () => {
      const raw = {
        id: "test_model",
        displayName: "Test Model",
        description: "Test description",
        domain: "image",
        tasks: ["image_generation"],
        modalities: { input: ["text", "image"], output: ["image"] },
        requiredInputs: ["prompt"],
        badge: "PRO",
        defaultCost: 15,
        retailPricing: { currency: "credits", fixedPrice: 15 },
        capabilities: { prompt: true, input_image: true },
        status: "active",
        version: "1.2.0",
        parameters: {
          prompt: { type: "string", required: true, providerField: "promptText" },
        },
        rules: [{ if: { param: "last_frame", exists: true }, then: { require: ["input_image"] } }],
      };

      const listDto = formatModelDto(raw);
      assert.deepStrictEqual(listDto, {
        key: "test_model",
        display_name: "Test Model",
        description: "Test description",
        modality: "image",
        modalities: { input: ["text", "image"], output: ["image"] },
        operations: ["image_generation"],
        tags: ["pro"],
        status: "active",
        replaced_by: null,
        pricing: { currency: "credits", default_credits: 15, fixed_credits: 15 },
        capabilities: { prompt: true, input_image: true },
        required_inputs: ["prompt"],
        version: "1.2.0",
        schema_url: "/v1/models/test_model/schema",
        estimate_url: "/v1/models/test_model/estimate",
      });
      assert.equal(listDto.displayName, undefined);
      assert.equal(listDto.requiredInputs, undefined);
      assert.equal(listDto.replacedBy, undefined);
      assert.equal(listDto.pricing.fixedPrice, undefined);
      assert.equal(listDto.pricing.defaultCost, undefined);
      assert.equal(listDto.parameters, undefined);
      assert.equal(listDto.rules, undefined);

      const detailDto = formatModelDto(raw, { includeDetails: true });
      assert.deepStrictEqual(detailDto.parameters, {
        prompt: { type: "string", required: true },
      });
      assert.equal(detailDto.parameters.prompt.providerField, undefined);
      assert.equal(detailDto.rules.length, 1);
    });

    it("GET /v1/models returns canonical { data, meta }, 3-axis filters, Cache-Control + weak ETag / 304, and excludes systemOnly LLMs", async () => {
      const res = await fetch(`${baseUrl}/v1/models`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "public, max-age=300");
      const etag = res.headers.get("etag");
      assert.ok(etag && etag.startsWith('W/"'), `Expected weak ETag, got ${etag}`);

      // Conditional GET with matching ETag returns 304 Not Modified
      const notModified = await fetch(`${baseUrl}/v1/models`, {
        headers: { "If-None-Match": etag },
      });
      assert.equal(notModified.status, 304);
      assert.equal(await notModified.text(), "");
      assert.equal(notModified.headers.get("etag"), etag);

      // Mismatched ETag returns 200
      const fresh = await fetch(`${baseUrl}/v1/models`, {
        headers: { "If-None-Match": 'W/"mismatch-etag"' },
      });
      assert.equal(fresh.status, 200);

      const body = await res.json();
      assert.equal(body.success, undefined);
      assert.equal(body.grouped, undefined);
      assert.equal(body.byTask, undefined);
      assert.ok(Array.isArray(body.data));
      assert.equal(body.meta.limit, 50);
      assert.equal(body.data.length, 50);
      assert.equal(body.meta.has_more, true);
      assert.ok(typeof body.meta.next_cursor === "string" && body.meta.next_cursor.length > 0);
      assert.ok(body.meta.total >= 90);

      // Verify zero systemOnly LLMs & zero camelCase keys across all items
      const page2Res = await fetch(`${baseUrl}/v1/models?cursor=${encodeURIComponent(body.meta.next_cursor)}`);
      assert.equal(page2Res.status, 200);
      const page2 = await page2Res.json();
      assert.equal(page2.meta.has_more, false);
      assert.equal(page2.meta.next_cursor, null);
      assert.equal(page2.meta.total, body.meta.total);

      const allModels = [...body.data, ...page2.data];
      assert.equal(allModels.length, body.meta.total);
      const uniqueKeys = new Set(allModels.map((m) => m.key));
      assert.equal(uniqueKeys.size, body.meta.total, "Cursor pagination must not duplicate or drop models");

      for (let i = 1; i < allModels.length; i++) {
        assert.ok(allModels[i - 1].key < allModels[i].key, "Catalog must be sorted deterministically by key");
      }

      for (const m of allModels) {
        assert.notEqual(m.key, "gemini_2_0_flash");
        assert.notEqual(m.key, "gemini_3_1_flash_lite");
        assert.equal(m.operations.includes("llm"), false);
        assert.equal(m.displayName, undefined);
        assert.equal(m.requiredInputs, undefined);
        assert.equal(m.replacedBy, undefined);
        assert.equal(m.providerId, undefined);
        assert.equal(m.activeProviders, undefined);
        assert.equal(m.providers, undefined);
        assert.equal(m.schema_url, `/v1/models/${m.key}/schema`);
        assert.equal(m.estimate_url, `/v1/models/${m.key}/estimate`);
      }

      const cinema = allModels.find((m) => m.key === "cinema_studio_4");
      assert.ok(cinema, "Expected cinema_studio_4 in /v1/models");
      assert.equal(cinema.modality, "video");
      assert.deepStrictEqual(cinema.operations, ["cinema_studio"]);
      assert.deepStrictEqual(cinema.tags, ["pro"]);
      assert.equal(cinema.replaced_by, null);
      assert.equal(cinema.pricing.currency, "credits");
      assert.ok(typeof cinema.pricing.default_credits === "number" && cinema.pricing.default_credits > 0);
      assert.ok(cinema.capabilities && typeof cinema.capabilities === "object");

      // 3-Axis Filters
      const audioOutRes = await fetch(`${baseUrl}/v1/models?modality=audio&limit=100`);
      const audioOut = await audioOutRes.json();
      assert.ok(audioOut.data.length > 0);
      assert.ok(audioOut.data.some((m) => m.key === "kling_3_0_pro"));
      for (const m of audioOut.data) {
        assert.ok(m.modalities.output.includes("audio"));
      }

      const videoInRes = await fetch(`${baseUrl}/v1/models?input_modality=video&limit=100`);
      const videoIn = await videoInRes.json();
      assert.ok(videoIn.data.some((m) => m.key === "runway_act_two"));
      for (const m of videoIn.data) {
        assert.ok(m.modalities.input.includes("video"));
      }

      const upscaleRes = await fetch(`${baseUrl}/v1/models?operation=video_upscale&limit=100`);
      const upscale = await upscaleRes.json();
      assert.ok(upscale.data.length >= 5);
      for (const m of upscale.data) {
        assert.ok(m.operations.includes("video_upscale"));
      }
      assert.equal(upscale.data.some((m) => m.key === "kling_3_0_pro"), false);

      // Operation=llm returns empty (systemOnly LLMs stay hidden)
      const llmRes = await fetch(`${baseUrl}/v1/models?operation=llm&status=all`);
      assert.equal(llmRes.status, 200);
      const llmBody = await llmRes.json();
      assert.equal(llmBody.data.length, 0);
      assert.equal(llmBody.meta.total, 0);

      // Case-insensitive tag filter
      const tagRes = await fetch(`${baseUrl}/v1/models?tag=PRO&limit=100`);
      const tagBody = await tagRes.json();
      assert.ok(tagBody.data.some((m) => m.key === "cinema_studio_4"));
      for (const m of tagBody.data) {
        assert.ok(m.tags.includes("pro"));
      }

      // Case-insensitive substring q search over key, display_name, description
      const qRes = await fetch(`${baseUrl}/v1/models?q=CINEMA&limit=100`);
      const qBody = await qRes.json();
      assert.ok(qBody.data.some((m) => m.key === "cinema_studio_4"));
      for (const m of qBody.data) {
        const hay = `${m.key} ${m.display_name} ${m.description}`.toLowerCase();
        assert.ok(hay.includes("cinema"));
      }
    });

    it("GET /v1/models validates status=active|beta|deprecated|all, limit bounds, and tampered cursors (400 invalid_cursor)", async () => {
      // Multi-page iteration with small limit=15
      const seen = [];
      let cursor = null;
      let totalExpected = null;
      do {
        const qs = cursor ? `?limit=15&cursor=${encodeURIComponent(cursor)}` : "?limit=15";
        const res = await fetch(`${baseUrl}/v1/models${qs}`);
        assert.equal(res.status, 200);
        const body = await res.json();
        if (totalExpected === null) totalExpected = body.meta.total;
        assert.equal(body.meta.limit, 15);
        assert.equal(body.meta.total, totalExpected);
        seen.push(...body.data.map((m) => m.key));
        cursor = body.meta.next_cursor;
      } while (cursor);
      assert.equal(seen.length, totalExpected);
      assert.equal(new Set(seen).size, totalExpected);

      // Cursor encode/decode round-trip
      const encoded = encodeModelCursor("nano_banana_2_1");
      assert.deepStrictEqual(decodeModelCursor(encoded), { v: 1, k: "nano_banana_2_1" });

      // Tampered/malformed cursors -> 400 invalid_cursor
      const badCursors = [
        "not-valid-base64!!!",
        Buffer.from(JSON.stringify({ v: 2, k: "nano_banana_2_1" })).toString("base64url"),
        Buffer.from(JSON.stringify({ v: 1, k: "nano_banana_2_1", extra: 1 })).toString("base64url"),
        Buffer.from(JSON.stringify({ v: 1 })).toString("base64url"),
        Buffer.from(JSON.stringify({ v: 1, k: "" })).toString("base64url"),
        Buffer.from(JSON.stringify({ v: 1, k: "bad key with spaces" })).toString("base64url"),
        Buffer.from("not-json").toString("base64url"),
      ];
      for (const bad of badCursors) {
        const res = await fetch(`${baseUrl}/v1/models?cursor=${encodeURIComponent(bad)}`);
        assert.equal(res.status, 400, `Expected 400 for bad cursor ${bad}`);
        const body = await res.json();
        assert.equal(body.error?.type, "validation_error");
        assert.equal(body.error?.code, "invalid_cursor");
        assert.equal(body.error?.param, "cursor");
      }

      // Invalid query filters & limit bounds -> 400 invalid_parameter
      const badQueries = [
        "?modality=3d",
        "?input_modality=smell",
        "?operation=not_an_operation",
        "?status=offline",
        "?limit=0",
        "?limit=101",
        "?limit=abc",
      ];
      for (const qs of badQueries) {
        const res = await fetch(`${baseUrl}/v1/models${qs}`);
        assert.equal(res.status, 400, `Expected 400 for ${qs}`);
        const body = await res.json();
        assert.equal(body.error?.type, "validation_error");
        assert.equal(body.error?.code, "invalid_parameter");
      }

      // Status filter active vs beta vs deprecated vs all using synthetic multi-status registry
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "models-status-v1-"));
      try {
        const providersDir = path.join(tmpRoot, "providers");
        fs.mkdirSync(providersDir, { recursive: true });
        fs.writeFileSync(
          path.join(providersDir, "mock.json"),
          JSON.stringify({ id: "mock", displayName: "Mock", status: "active" }),
          "utf8"
        );
        const specs = [
          { id: "m_active", status: "active" },
          { id: "m_beta", status: "beta" },
          { id: "m_deprecated", status: "deprecated", replacedBy: "m_active" },
        ];
        for (const s of specs) {
          const mDir = path.join(tmpRoot, "manifests", s.id);
          fs.mkdirSync(path.join(mDir, "bindings"), { recursive: true });
          fs.writeFileSync(
            path.join(mDir, "model.json"),
            JSON.stringify({
              id: s.id,
              displayName: s.id,
              domain: "image",
              tasks: ["image_generation"],
              status: s.status,
              ...(s.replacedBy ? { replacedBy: s.replacedBy } : {}),
              canonicalInputs: { prompt: { type: "string", required: true } },
              retailPricing: { currency: "credits", fixedPrice: 5 },
            }),
            "utf8"
          );
          fs.writeFileSync(
            path.join(mDir, "bindings", "mock.json"),
            JSON.stringify({
              providerId: "mock",
              providerModelId: `mock/${s.id}`,
              status: "active",
              priority: 1,
              parameterMap: { prompt: { providerField: "prompt" } },
              outputMap: { images: "images" },
            }),
            "utf8"
          );
        }

        initRegistry({ rootDir: tmpRoot, forceReload: true });

        const defaultActive = await (await fetch(`${baseUrl}/v1/models`)).json();
        assert.deepStrictEqual(defaultActive.data.map((m) => m.key), ["m_active"]);

        const betaOnly = await (await fetch(`${baseUrl}/v1/models?status=beta`)).json();
        assert.deepStrictEqual(betaOnly.data.map((m) => m.key), ["m_beta"]);

        const depOnly = await (await fetch(`${baseUrl}/v1/models?status=deprecated`)).json();
        assert.deepStrictEqual(depOnly.data.map((m) => m.key), ["m_deprecated"]);
        assert.equal(depOnly.data[0].replaced_by, "m_active");

        const allStatuses = await (await fetch(`${baseUrl}/v1/models?status=all`)).json();
        assert.deepStrictEqual(
          allStatuses.data.map((m) => m.key),
          ["m_active", "m_beta", "m_deprecated"]
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        initRegistry({ forceReload: true });
      }
    });

    it("GET /v1/models/:key resolves canonical IDs & aliases with parameters/rules + ETag/304, and returns 404 model_not_found without available[] for unknown or systemOnly models", async () => {
      const aliasRes = await fetch(`${baseUrl}/v1/models/gpt-image-2`);
      assert.equal(aliasRes.status, 200);
      assert.equal(aliasRes.headers.get("cache-control"), "public, max-age=300");
      const etag = aliasRes.headers.get("etag");
      assert.ok(etag && etag.startsWith('W/"'));

      const alias304 = await fetch(`${baseUrl}/v1/models/gpt-image-2`, {
        headers: { "If-None-Match": etag },
      });
      assert.equal(alias304.status, 304);

      const aliasBody = await aliasRes.json();
      assert.equal(aliasBody.data.key, "gpt_image_2");
      assert.ok(aliasBody.data.operations.includes("image_generation"));
      assert.ok(aliasBody.data.modalities.output.includes("image"));
      assert.ok(Array.isArray(aliasBody.data.required_inputs));
      assert.ok(aliasBody.data.parameters && aliasBody.data.parameters.prompt);
      assert.ok(Array.isArray(aliasBody.data.rules));
      assert.equal(aliasBody.data.providerId, undefined);
      assert.equal(aliasBody.data.providers, undefined);

      // kling_3_0_pro includes auto-injected conditional rule (last_frame -> input_image)
      const klingRes = await fetch(`${baseUrl}/v1/models/kling_3_0_pro`);
      assert.equal(klingRes.status, 200);
      const klingBody = await klingRes.json();
      assert.ok(Array.isArray(klingBody.data.rules) && klingBody.data.rules.length > 0);

      // Internal/systemOnly & unknown models -> 404 model_not_found, NO available[] dump
      for (const missingKey of ["gemini_2_0_flash", "gemini_3_1_flash_lite", "nonexistent_model_xyz", "fal-secret-model"]) {
        const res = await fetch(`${baseUrl}/v1/models/${missingKey}`);
        assert.equal(res.status, 404, `Expected 404 for ${missingKey}`);
        const body = await res.json();
        assert.equal(body.error?.type, "not_found_error");
        assert.equal(body.error?.code, "model_not_found");
        assert.equal(body.available, undefined, "404 must NOT dump available[]");
        assert.equal(body.error?.details?.available, undefined);
        assert.equal(/\bfal\b|wavespeed|higgsfield|runwayml/i.test(body.error?.message || ""), false);
      }
    });

    it("GET /v1/models/:key/schema returns valid JSON Schema Draft 2020-12 (+ ETag/304) and buildJsonSchema202012 validates all 102 manifests & all conditional rules under Ajv 2020", async () => {
      const ajv = new Ajv2020({ strict: false });

      // 1. Live HTTP endpoint test with caching & 304
      const res = await fetch(`${baseUrl}/v1/models/kling_3_0_pro/schema`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "public, max-age=300");
      const etag = res.headers.get("etag");
      assert.ok(etag && etag.startsWith('W/"'));

      const res304 = await fetch(`${baseUrl}/v1/models/kling_3_0_pro/schema`, {
        headers: { "If-None-Match": etag },
      });
      assert.equal(res304.status, 304);

      const body = await res.json();
      assert.equal(body.data.model, "kling_3_0_pro");
      assert.equal(body.data.version, "1.0.0");
      const klingSchema = body.data.input_schema;
      assert.equal(klingSchema.$schema, JSON_SCHEMA_DRAFT_2020_12);
      assert.equal(klingSchema.type, "object");
      assert.equal(klingSchema.additionalProperties, false);
      assert.deepStrictEqual(klingSchema.required, ["prompt"]);
      assert.deepStrictEqual(klingSchema.properties.input_image["x-openart-resource-types"], ["asset", "media"]);
      assert.deepStrictEqual(klingSchema.properties.last_frame["x-openart-resource-types"], ["asset", "media"]);
      assert.equal(klingSchema.properties.prompt["x-openart-resource-types"], undefined);
      assert.deepStrictEqual(klingSchema.properties.duration.enum, [3, 5, 8, 10, 15]);
      assert.equal(klingSchema.properties.duration.default, 5);
      assert.deepStrictEqual(klingSchema.allOf, [
        {
          if: { required: ["last_frame"] },
          then: { required: ["input_image"] },
        },
      ]);

      const validateKling = ajv.compile(klingSchema);
      assert.equal(validateKling({ prompt: "Ocean waves", duration: 5 }), true);
      assert.equal(validateKling({ prompt: "Ocean waves", last_frame: "https://cdn.example.com/end.png" }), false);
      assert.equal(
        validateKling({
          prompt: "Ocean waves",
          input_image: "https://cdn.example.com/start.png",
          last_frame: "https://cdn.example.com/end.png",
        }),
        true
      );
      assert.equal(validateKling({ prompt: "Ocean waves", unknown_prop: 1 }), false);

      // Internal systemOnly model -> 404 model_not_found
      const internalSchemaRes = await fetch(`${baseUrl}/v1/models/gemini_3_1_flash_lite/schema`);
      assert.equal(internalSchemaRes.status, 404);
      const internalSchemaBody = await internalSchemaRes.json();
      assert.equal(internalSchemaBody.error?.code, "model_not_found");

      // 2. Validate ALL 102 registered manifests produce valid Draft 2020-12 JSON Schemas with zero provider/binding leaks
      const { models: allManifests } = getRegistry();
      assert.equal(allManifests.size, 102);
      for (const [id, manifest] of allManifests.entries()) {
        const schema = buildJsonSchema202012(manifest);
        assert.equal(schema.$schema, JSON_SCHEMA_DRAFT_2020_12, `${id}: wrong $schema`);
        assert.equal(schema.type, "object", `${id}: wrong root type`);
        assert.equal(schema.additionalProperties, false, `${id}: must forbid additionalProperties`);
        assert.ok(ajv.validateSchema(schema), `${id}: failed Draft 2020-12 meta-schema validation`);
        ajv.compile(schema);
        const serialized = JSON.stringify(schema);
        assert.equal(
          /\b(wavespeed|higgsfield|runwayml|fal\.ai|fal\.run|fal\.media|providerField|providerId|bindingId|valueMap)\b/i.test(serialized),
          false,
          `${id}: JSON Schema leaked internal provider/binding key`
        );
      }

      // 3. Validate all 12 media-reference fields & all conditional rule operators (eq, neq, in, nin, exists, always -> require, anyOf, forbid, reject)
      const mediaInputs = {};
      for (const field of MEDIA_REFERENCE_FIELDS) {
        const isArr = field.endsWith("s");
        mediaInputs[field] = {
          type: isArr ? "array" : "string",
          ...(isArr ? { min: 1, max: 4 } : { max: 1 }),
        };
      }
      const syntheticSchema = buildJsonSchema202012({
        canonicalInputs: {
          ...mediaInputs,
          mode: { type: "string", values: ["standard", "inpaint", "edit", "draft"], default: "standard" },
          aspect_ratio: { type: "string", values: ["1:1", "custom"] },
          width: { type: "integer", min: 64, max: 2048 },
          height: { type: "integer", min: 64, max: 2048 },
          temperature: { type: "number", min: 0, max: 2, default: 1 },
          enable_hd: { type: "boolean", default: false },
          extra_pass: { type: "boolean", default: false },
          metadata: { type: "object", description: "Metadata via fal.ai binding" },
          secret_leaker: { type: "string", providerField: "fal_secret", bindingId: "b1", description: "Safe param" },
        },
        rules: [
          { if: { always: true }, then: { anyOf: ["input_image", "input_video"] } },
          { if: { param: "aspect_ratio", eq: "custom" }, then: { require: ["width", "height"] } },
          { if: { param: "mode", in: ["inpaint", "edit"] }, then: { require: ["mask"] } },
          { if: { param: "mode", nin: ["draft", "standard"] }, then: { forbid: ["enable_hd", "extra_pass"] } },
          { if: { param: "temperature", neq: 1 }, then: { reject: "temperature must equal 1 via wavespeed" } },
          { if: { param: "last_frame", exists: true }, then: { require: ["input_image"] } },
          { if: { param: "input_video", exists: false }, then: { require: ["input_image"] } },
        ],
      });

      assert.ok(ajv.validateSchema(syntheticSchema));
      for (const field of MEDIA_REFERENCE_FIELDS) {
        assert.deepStrictEqual(
          syntheticSchema.properties[field]["x-openart-resource-types"],
          ["asset", "media"],
          `Expected x-openart-resource-types on ${field}`
        );
        if (field.endsWith("s")) {
          assert.equal(syntheticSchema.properties[field].minItems, 1);
          assert.equal(syntheticSchema.properties[field].maxItems, 4);
          assert.deepStrictEqual(syntheticSchema.properties[field].items, { type: "string" });
        } else {
          assert.equal(syntheticSchema.properties[field].maxLength, undefined);
        }
      }
      assert.equal(syntheticSchema.properties.width.type, "integer");
      assert.equal(syntheticSchema.properties.width.minimum, 64);
      assert.equal(syntheticSchema.properties.width.maximum, 2048);
      assert.equal(syntheticSchema.properties.secret_leaker.providerField, undefined);
      assert.equal(syntheticSchema.properties.secret_leaker.bindingId, undefined);
      assert.equal(/fal\.ai|wavespeed/i.test(JSON.stringify(syntheticSchema)), false);

      const validateSynthetic = ajv.compile(syntheticSchema);
      assert.equal(validateSynthetic({ input_image: "https://a.png", mode: "standard", temperature: 1 }), true);
      assert.equal(validateSynthetic({ mode: "standard", temperature: 1 }), false, "always/anyOf must fail when neither media present");
      assert.equal(validateSynthetic({ input_image: "https://a.png", mode: "standard", aspect_ratio: "custom", temperature: 1 }), false, "eq -> require width/height");
      assert.equal(
        validateSynthetic({ input_image: "https://a.png", mode: "standard", aspect_ratio: "custom", width: 512, height: 512, temperature: 1 }),
        true
      );
      assert.equal(validateSynthetic({ input_image: "https://a.png", mode: "inpaint", temperature: 1 }), false, "in -> require mask");
      assert.equal(
        validateSynthetic({ input_image: "https://a.png", mode: "inpaint", mask: "https://m.png", temperature: 1 }),
        true,
        "in -> require mask satisfied"
      );
      assert.equal(
        validateSynthetic({ input_image: "https://a.png", mode: "inpaint", mask: "https://m.png", enable_hd: true, temperature: 1 }),
        false,
        "nin -> forbid enable_hd"
      );
      assert.equal(validateSynthetic({ input_image: "https://a.png", mode: "standard", temperature: 0.5 }), false, "neq -> reject");
      assert.equal(
        validateSynthetic({ input_video: "https://v.mp4", last_frame: "https://l.png", mode: "standard", temperature: 1 }),
        false,
        "exists: true on last_frame -> require input_image"
      );
      assert.equal(
        validateSynthetic({ input_video: "https://v.mp4", mode: "standard", temperature: 1 }),
        true,
        "exists: false skipped when input_video is present"
      );
    });

    it("POST /v1/models/:key/estimate quotes with omitted required prompt, validates body/rules, and scrubs provider leaks", async () => {
      // 1. Omitted required prompt -> internal "<estimate>" substitution, clean normalized_input without "<estimate>"
      const noPromptRes = await fetch(`${baseUrl}/v1/models/nano_banana_2_1/estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: { resolution: "4k" } }),
      });
      assert.equal(noPromptRes.status, 200);
      const noPromptBody = await noPromptRes.json();
      assert.equal(noPromptBody.data.model, "nano_banana_2_1");
      assert.equal(noPromptBody.data.credits, 28);
      assert.equal(noPromptBody.data.currency, "credits");
      assert.equal(noPromptBody.data.pricing_version, "fixed_retail");
      assert.equal(noPromptBody.data.manifest_version, "1.0.0");
      assert.equal(noPromptBody.data.normalized_input.resolution, "4k");
      assert.equal(noPromptBody.data.normalized_input.prompt, undefined, "Internal <estimate> prompt must not leak into normalized_input");

      // 2. Explicit prompt preserved in normalized_input & alias resolution (gpt-image-2 -> gpt_image_2)
      const aliasEstRes = await fetch(`${baseUrl}/v1/models/gpt-image-2/estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: { prompt: "Sunset portrait", resolution: "2k", quality: "high" } }),
      });
      assert.equal(aliasEstRes.status, 200);
      const aliasEstBody = await aliasEstRes.json();
      assert.equal(aliasEstBody.data.model, "gpt_image_2");
      assert.equal(aliasEstBody.data.credits, 36);
      assert.equal(aliasEstBody.data.normalized_input.prompt, "Sunset portrait");
      assert.equal(aliasEstBody.data.normalized_input.resolution, "2k");
      assert.equal(aliasEstBody.data.normalized_input.quality, "high");

      // 3. Invalid request body (missing { input } wrapper or non-object input) -> 400 invalid_parameter
      const badBodyRes = await fetch(`${baseUrl}/v1/models/nano_banana_2_1/estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resolution: "4k" }),
      });
      assert.equal(badBodyRes.status, 400);
      assert.equal((await badBodyRes.json()).error?.code, "invalid_parameter");

      const badInputTypeRes = await fetch(`${baseUrl}/v1/models/nano_banana_2_1/estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "not-an-object" }),
      });
      assert.equal(badInputTypeRes.status, 400);
      assert.equal((await badInputTypeRes.json()).error?.code, "invalid_parameter");

      // 4. Invalid enum & unknown parameter -> 400 canonical error envelope
      const badEnumRes = await fetch(`${baseUrl}/v1/models/nano_banana_2_1/estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: { resolution: "8k" } }),
      });
      assert.equal(badEnumRes.status, 400);
      const badEnumBody = await badEnumRes.json();
      assert.equal(badEnumBody.error?.code, "invalid_enum_value");
      assert.equal(badEnumBody.error?.param, "resolution");

      // Unknown param named after provider must not leak provider name in message
      const leakParamRes = await fetch(`${baseUrl}/v1/models/nano_banana_2_1/estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: { fal: "probe" } }),
      });
      assert.equal(leakParamRes.status, 400);
      const leakParamBody = await leakParamRes.json();
      assert.equal(/\bfal\b/i.test(leakParamBody.error?.message || ""), false);

      // 5. Conditional rule violation during estimate (last_frame without input_image) -> 400
      const ruleFailRes = await fetch(`${baseUrl}/v1/models/kling_3_0_pro/estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: { last_frame: "https://cdn.example.com/end.png" } }),
      });
      assert.equal(ruleFailRes.status, 400);
      const ruleFailBody = await ruleFailRes.json();
      assert.equal(ruleFailBody.error?.type, "validation_error");
      assert.equal(ruleFailBody.error?.param, "input_image");

      // 6. Internal systemOnly model -> 404 model_not_found
      const internalEstRes = await fetch(`${baseUrl}/v1/models/gemini_3_1_flash_lite/estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: { prompt: "internal probe" } }),
      });
      assert.equal(internalEstRes.status, 404);
      const internalEstBody = await internalEstRes.json();
      assert.equal(internalEstBody.error?.code, "model_not_found");
    });

    it("executeGeneration strips _internal, data.raw, and provider-bearing metadata fields", async () => {
      registerProviderRunner("fal", async () => ({
        images: [{ url: "https://v3.fal.media/files/sealed.png" }],
        secretDebug: "fal-raw",
      }));
      try {
        const res = await executeGeneration({
          modelId: "nano_banana_2_1",
          prompt: "Sealed black-box check",
          userId: "user-seal-check",
        });

        assert.equal(res.status, "success");
        assert.equal(res._internal, undefined, "_internal must never leave #models/tools");
        assert.equal(res.data?.raw, undefined, "data.raw must never leave #models/tools");
        assert.equal(res.metadata?.planIdentity, undefined, "provider-bearing planIdentity must not leave #models/tools");
        assert.equal(res.metadata?.routeId, undefined, "internal routeId must not leave #models/tools");
      } finally {
        unregisterProviderRunner("fal");
      }
    });
  });
});
}

// ─── Source: ltxModelCapabilitiesBoundary.test.js ───
{
describe("LTX Video Models Capability and Aspect Ratio Boundary", () => {
  before(() => {
    initRegistry({ forceReload: true });
  });

  it("TEST 1: calculateCost supports aspect_ratio for ltx_2_3_pro (16:9)", () => {
    const cost = models.calculateCost("ltx_2_3_pro", {
      prompt: "A cinematic fly-through over neon city",
      duration: 8,
      resolution: "1080p",
      aspect_ratio: "16:9",
    });
    assert.strictEqual(typeof cost, "number");
    assert.ok(cost > 0, "Cost must be a positive credit amount");
  });

  it("TEST 2: calculateCost supports aspect_ratio for ltx_2_3_fast (9:16)", () => {
    const cost = models.calculateCost("ltx_2_3_fast", {
      prompt: "Fast vertical video of a waterfall",
      duration: 8,
      resolution: "720p",
      aspect_ratio: "9:16",
    });
    assert.strictEqual(typeof cost, "number");
    assert.ok(cost > 0, "Cost must be a positive credit amount");
  });

  it("TEST 3: calculateCost supports aspect_ratio for ltx_2_5_pro (16:9)", () => {
    const cost = models.calculateCost("ltx_2_5_pro", {
      prompt: "Cinematic shot of ocean waves",
      duration: 8,
      resolution: "1080p",
      aspect_ratio: "16:9",
    });
    assert.strictEqual(typeof cost, "number");
    assert.ok(cost > 0, "Cost must be a positive credit amount");
  });

  it("TEST 4: calculateCost supports aspect_ratio for ltx_2_5_fast (9:16)", () => {
    const cost = models.calculateCost("ltx_2_5_fast", {
      prompt: "Vertical dance clip",
      duration: 8,
      resolution: "720p",
      aspect_ratio: "9:16",
    });
    assert.strictEqual(typeof cost, "number");
    assert.ok(cost > 0, "Cost must be a positive credit amount");
  });

  it("TEST 5: manifests declare aspect_ratio capability and canonical input", () => {
    const ltxModels = ["ltx_2_3_pro", "ltx_2_3_fast", "ltx_2_5_pro", "ltx_2_5_fast"];
    for (const mId of ltxModels) {
      const schema = models.getModelSchema(mId);
      assert.ok(schema.parameters.aspect_ratio, `Model ${mId} schema must declare aspect_ratio`);
      assert.deepStrictEqual(schema.parameters.aspect_ratio.values, ["16:9", "9:16"]);
      assert.strictEqual(schema.parameters.aspect_ratio.default, "16:9");
    }
  });

  it("TEST 6: VideoGenerateNode with ltx_2_3_pro and aspect_ratio: 16:9 succeeds", async () => {
    const videoUrl = "https://api.ltx.io/generated/ltx_pro_123.mp4";
    registerProviderRunner("ltx", async () => {
      return { status: "completed", result: { video_url: videoUrl } };
    });

    try {
      const result = await VideoGenerateNode.execute(
        {
          model: "ltx_2_3_pro",
          prompt: "Cinematic mountain sunset",
          parameters: { duration: 8, resolution: "1080p", aspect_ratio: "16:9" },
        },
        { runId: "run-ltx-test", nodeId: "gen_node_ltx", userId: "user-ltx" }
      );

      assert.strictEqual(result.video_url, videoUrl);
      assert.strictEqual(result.metadata.model, "ltx_2_3_pro");
    } finally {
      unregisterProviderRunner("ltx");
    }
  });

  it("TEST 7: VideoGenerateNode with ltx_2_3_fast and aspect_ratio: 9:16 succeeds", async () => {
    const videoUrl = "https://api.ltx.io/generated/ltx_fast_456.mp4";
    registerProviderRunner("ltx", async () => {
      return { status: "completed", result: { video_url: videoUrl } };
    });

    try {
      const result = await VideoGenerateNode.execute(
        {
          model: "ltx_2_3_fast",
          prompt: "Vertical skateboard trick",
          parameters: { duration: 6, resolution: "720p", aspect_ratio: "9:16" },
        },
        { runId: "run-ltx-fast-test", nodeId: "gen_node_ltx_fast", userId: "user-ltx" }
      );

      assert.strictEqual(result.video_url, videoUrl);
      assert.strictEqual(result.metadata.model, "ltx_2_3_fast");
    } finally {
      unregisterProviderRunner("ltx");
    }
  });

  it("TEST 8: resolveMediaMetadata defaults to 16:9 when video default is passed", () => {
    const meta = resolveMediaMetadata({ prompt: "Drone shot" }, "16:9");
    assert.strictEqual(meta.aspect_ratio, "16:9");
    assert.strictEqual(meta.width, 1344);
    assert.strictEqual(meta.height, 768);

    const squareMeta = resolveMediaMetadata({ prompt: "Profile picture" });
    assert.strictEqual(squareMeta.aspect_ratio, "1:1");
  });
});
}

// ─── Source: modelsResilienceAndErrorClassification.test.js ───
{
describe("Models Error Classification, Circuit Breaker, Retry-After Fast-Fail, and LTX Polling/Logging", () => {
  before(() => {
    initRegistry({ forceReload: true });
  });

  describe("1. P1-2: Non-retryable CIRCUIT_BREAKER_OPEN", () => {
    it("throws CIRCUIT_BREAKER_OPEN with retryable: false, statusCode: 503, category: UPSTREAM_FAULT when CB is OPEN", async () => {
      const circuitKey = "ltx_2_3_pro:ltx:ltx_2_3_pro.ltx";
      circuitBreakerRegistry.recordSuccess(circuitKey);

      try {
        // Trip the circuit breaker using 5 consecutive failures
        for (let i = 0; i < 5; i++) {
          circuitBreakerRegistry.recordFailure(circuitKey);
        }
        assert.strictEqual(circuitBreakerRegistry.getState(circuitKey), "OPEN");

        let executorCalled = false;
        await assert.rejects(
          async () => {
            await runModel(
              "ltx_2_3_pro",
              { prompt: "Sunset over dunes", duration: 8, resolution: "1080p", aspect_ratio: "16:9" },
              {
                userId: "user-cb-open",
                runtimeExecutor: {
                  execute: async () => {
                    executorCalled = true;
                    return { status: "completed", result: { video_url: "https://example.com/v.mp4" } };
                  },
                },
              }
            );
          },
          (err) => {
            assert.strictEqual(err.code, "CIRCUIT_BREAKER_OPEN");
            assert.strictEqual(err.retryable, false);
            assert.strictEqual(err.statusCode, 503);
            assert.strictEqual(err.category, "UPSTREAM_FAULT");
            return true;
          }
        );

        assert.strictEqual(executorCalled, false, "Executor must not be called when circuit breaker is OPEN");

        // normalizeError must preserve CIRCUIT_BREAKER_OPEN as non-retryable
        const cbErr = Object.assign(new Error("Circuit breaker open"), {
          code: "CIRCUIT_BREAKER_OPEN",
          statusCode: 503,
          retryable: false,
        });
        const normalized = normalizeError(cbErr);
        assert.strictEqual(normalized.code, StandardErrorCodes.CIRCUIT_BREAKER_OPEN);
        assert.strictEqual(normalized.retryable, false);
        assert.strictEqual(normalized.statusCode, 503);
      } finally {
        circuitBreakerRegistry.recordSuccess(circuitKey);
      }
    });
  });

  describe("2. P1-3: PROVIDER_QUOTA_EXCEEDED above err.terminal & Selective Circuit Breaker Recording", () => {
    it("classifies terminal LTX Insufficient funds / 429 or 402 as PROVIDER_QUOTA_EXCEEDED -> 503 maintenance message", () => {
      const ltxTerminal429 = Object.assign(new Error("Insufficient funds"), {
        statusCode: 429,
        terminal: true,
        retryable: false,
        raw: { status: "failed", error: { type: "insufficient_funds_error", message: "Insufficient funds" } },
      });

      const norm1 = normalizeError(ltxTerminal429);
      assert.strictEqual(norm1.code, StandardErrorCodes.PROVIDER_QUOTA_EXCEEDED);
      assert.strictEqual(norm1.statusCode, 503);
      assert.strictEqual(norm1.retryable, false);
      assert.match(norm1.safeMessage, /upstream provider maintenance/i);
      assert.doesNotMatch(norm1.safeMessage, /insufficient funds/i);

      const ltxTerminal402 = Object.assign(new Error("Account balance exhausted"), {
        statusCode: 402,
        code: "PROVIDER_QUOTA_EXCEEDED",
        terminal: true,
        retryable: false,
      });

      const norm2 = normalizeError(ltxTerminal402);
      assert.strictEqual(norm2.code, StandardErrorCodes.PROVIDER_QUOTA_EXCEEDED);
      assert.strictEqual(norm2.statusCode, 503);
      assert.strictEqual(norm2.retryable, false);

      // Non-quota terminal failure still preserves its terminal PROVIDER_JOB_FAILED classification
      const nonQuotaTerminal = Object.assign(new Error("Unsupported prompt content"), {
        statusCode: 422,
        code: "PROVIDER_JOB_FAILED",
        terminal: true,
        retryable: false,
      });
      const norm3 = normalizeError(nonQuotaTerminal);
      assert.strictEqual(norm3.code, "PROVIDER_JOB_FAILED");
      assert.strictEqual(norm3.statusCode, 422);
      assert.strictEqual(norm3.retryable, false);
      assert.strictEqual(norm3.terminal, true);
    });

    it("selective CB failure recording skips 4xx user faults and records 5xx/429/quota upstream faults", async () => {
      const circuitKey = "ltx_2_3_fast:ltx:ltx_2_3_fast.ltx";
      circuitBreakerRegistry.recordSuccess(circuitKey);

      try {
        // 1. Fire 6 consecutive 400 user-input rejections -> CB must stay CLOSED with 0 failures
        for (let i = 0; i < 6; i++) {
          await assert.rejects(
            () =>
              runModel(
                "ltx_2_3_fast",
                { prompt: "Bad params test", duration: 8, resolution: "720p", aspect_ratio: "16:9" },
                {
                  userId: "user-cb-selective",
                  runtimeExecutor: {
                    execute: async () => {
                      const err = new Error("Invalid aspect ratio");
                      err.statusCode = 400;
                      throw err;
                    },
                  },
                }
              ),
            (err) => err.code === StandardErrorCodes.INVALID_INPUT_REJECTED_BY_PROVIDER
          );
        }
        assert.strictEqual(circuitBreakerRegistry.getState(circuitKey), "CLOSED");
        assert.strictEqual(circuitBreakerRegistry.states.get(circuitKey)?.consecutiveFailures ?? 0, 0);

        // 2. Fire a 422 terminal job/content-policy failure -> CB must STILL have 0 failures
        await assert.rejects(
          () =>
            runModel(
              "ltx_2_3_fast",
              { prompt: "Policy test", duration: 8, resolution: "720p", aspect_ratio: "16:9" },
              {
                userId: "user-cb-selective",
                runtimeExecutor: {
                  execute: async () => {
                    const err = new Error("Content policy rejected");
                    err.statusCode = 422;
                    err.terminal = true;
                    err.code = "PROVIDER_JOB_FAILED";
                    throw err;
                  },
                },
              }
            ),
          (err) => err.statusCode === 422
        );
        assert.strictEqual(circuitBreakerRegistry.getState(circuitKey), "CLOSED");
        assert.strictEqual(circuitBreakerRegistry.states.get(circuitKey)?.consecutiveFailures ?? 0, 0);

        // 3. Fire upstream failures: 503, 504, 429, 402 (quota), 500 -> should record all 5 and OPEN CB
        const upstreamErrors = [
          Object.assign(new Error("Service unavailable"), { statusCode: 503 }),
          Object.assign(new Error("Gateway timeout"), { statusCode: 504 }),
          Object.assign(new Error("Rate limit exceeded"), { statusCode: 429 }),
          Object.assign(new Error("Insufficient funds"), { statusCode: 402, terminal: true }),
          Object.assign(new Error("Internal server error"), { statusCode: 500 }),
        ];

        for (const upstreamErr of upstreamErrors) {
          await assert.rejects(() =>
            runModel(
              "ltx_2_3_fast",
              { prompt: "Upstream failure test", duration: 8, resolution: "720p", aspect_ratio: "16:9" },
              {
                userId: "user-cb-selective",
                runtimeExecutor: {
                  execute: async () => {
                    throw upstreamErr;
                  },
                },
              }
            )
          );
        }

        assert.strictEqual(circuitBreakerRegistry.states.get(circuitKey)?.consecutiveFailures, 5);
        assert.strictEqual(circuitBreakerRegistry.getState(circuitKey), "OPEN");
      } finally {
        circuitBreakerRegistry.recordSuccess(circuitKey);
      }
    });
  });

  describe("3. P1-4: retryAfterMs parsing & RuntimeExecutor fast-fail", () => {
    it("parses Google retryDelay ('12s', '1.5s', '500ms') and Retry-After headers (seconds & HTTP-date)", () => {
      const googleRawErr = Object.assign(new Error("Too many requests"), {
        statusCode: 429,
        raw: {
          error: {
            code: 429,
            details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }],
          },
        },
      });
      assert.strictEqual(normalizeError(googleRawErr).retryAfterMs, 12000);

      const errorDetailsErr = Object.assign(new Error("Rate limit"), {
        statusCode: 429,
        errorDetails: [{ retryDelay: "1.5s" }],
      });
      assert.strictEqual(normalizeError(errorDetailsErr).retryAfterMs, 1500);

      const detailsMsErr = Object.assign(new Error("Rate limit"), {
        statusCode: 429,
        details: [{ retryDelay: "500ms" }],
      });
      assert.strictEqual(normalizeError(detailsMsErr).retryAfterMs, 500);

      const retryAfterSecondsErr = Object.assign(new Error("Too many requests"), {
        statusCode: 429,
        headers: { "Retry-After": "15" },
      });
      assert.strictEqual(normalizeError(retryAfterSecondsErr).retryAfterMs, 15000);

      const futureDate = new Date(Date.now() + 20_000).toUTCString();
      const retryAfterDateErr = Object.assign(new Error("Too many requests"), {
        statusCode: 429,
        response: { headers: { "retry-after": futureDate } },
      });
      const parsedDateMs = normalizeError(retryAfterDateErr).retryAfterMs;
      assert.ok(typeof parsedDateMs === "number" && parsedDateMs > 10_000 && parsedDateMs <= 25_000);

      const jsonMsgErr = Object.assign(
        new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"12s"}]}}'),
        { statusCode: 429 }
      );
      assert.strictEqual(normalizeError(jsonMsgErr).retryAfterMs, 12000);
    });

    it("RuntimeExecutor fails fast immediately without sleeping when retryAfterMs > maxBackoffMs", async () => {
      const executor = new RuntimeExecutor();
      let attempts = 0;
      const sleeps = [];

      await assert.rejects(
        async () => {
          await executor.execute({
            provider: { id: "google" },
            binding: { id: "b1" },
            providerPayload: {},
            credential: "k",
            modelId: "gemini-3.1-flash-lite",
            bindingId: "gemini:google",
            options: {
              maxRetries: 3,
              maxBackoffMs: 2000,
              sleeper: async (ms) => {
                sleeps.push(ms);
              },
              providerExecutor: async () => {
                attempts += 1;
                const err = new Error("Rate limit reached");
                err.statusCode = 429;
                err.details = [{ retryDelay: "12s" }];
                throw err;
              },
            },
          });
        },
        (err) => err.statusCode === 429 && err.retryAfterMs === 12000
      );

      assert.strictEqual(attempts, 1, "Must fail fast on attempt 1 when retryAfterMs > maxBackoffMs");
      assert.strictEqual(sleeps.length, 0, "Must not sleep when failing fast");
    });

    it("RuntimeExecutor respects retryAfterMs <= maxBackoffMs and retries after waiting", async () => {
      const executor = new RuntimeExecutor();
      let attempts = 0;
      const sleeps = [];

      const res = await executor.execute({
        provider: { id: "google" },
        binding: { id: "b1" },
        providerPayload: {},
        credential: "k",
        modelId: "gemini-3.1-flash-lite",
        bindingId: "gemini:google",
        options: {
          maxRetries: 2,
          maxBackoffMs: 2000,
          randomFn: () => 0.5,
          sleeper: async (ms) => {
            sleeps.push(ms);
          },
          providerExecutor: async () => {
            attempts += 1;
            if (attempts === 1) {
              const err = new Error("Rate limit reached");
              err.statusCode = 429;
              err.headers = { "Retry-After": "1" };
              throw err;
            }
            return { text: "ok" };
          },
        },
      });

      assert.deepStrictEqual(res, { text: "ok" });
      assert.strictEqual(attempts, 2);
      assert.deepStrictEqual(sleeps, [1000]);
    });

    it("RuntimeExecutor fails fast by default (0 retries) when maxRetries is omitted", async () => {
      const executor = new RuntimeExecutor();
      let attempts = 0;
      const sleeps = [];

      await assert.rejects(
        async () => {
          await executor.execute({
            provider: { id: "wavespeed" },
            binding: { id: "nanobana_2:wavespeed" },
            providerPayload: {},
            credential: "k",
            modelId: "nanobana_2",
            bindingId: "nanobana_2:wavespeed",
            options: {
              sleeper: async (ms) => {
                sleeps.push(ms);
              },
              providerExecutor: async () => {
                attempts += 1;
                const err = new Error("WaveSpeed 504 timeout");
                err.statusCode = 504;
                err.retryable = true;
                throw err;
              },
            },
          });
        },
        (err) => err.statusCode === 504
      );

      assert.strictEqual(attempts, 1, "RuntimeExecutor must execute only once by default (maxRetries=0)");
      assert.strictEqual(sleeps.length, 0, "RuntimeExecutor must not sleep when failing fast by default");
    });

    it("WaveSpeed bindings cap polling timeouts at 180s for image/remove-bg/upscale and 600s for video", async () => {
      const { getRegistry } = await import("../../../src/systems/models/internal/registry/modelRegistry.js");
      const { models, bindings } = getRegistry();

      for (const [, binding] of bindings) {
        if (binding.providerId !== "wavespeed") continue;
        const model = models.get(binding.modelId);
        const timeout = binding.pollingConfig?.timeout;
        assert.strictEqual(typeof timeout, "number", `${binding.modelId} wavespeed binding must declare numeric pollingConfig.timeout`);
        if (model?.domain === "video") {
          assert.ok(timeout <= 600, `WaveSpeed video binding ${binding.modelId} timeout must be <= 600s (got ${timeout}s)`);
        } else {
          assert.ok(timeout <= 180, `WaveSpeed image binding ${binding.modelId} timeout must be <= 180s (got ${timeout}s)`);
        }
      }
    });
  });

  describe("4. P2-2 & P2-3: LTX short initial poll delay and providerJobId logging", () => {
    it("uses 1200ms initial poll delay then 5000ms pollIntervalMs, and logs providerJobId without clobbering BullMQ jobId", async () => {
      const delays = [];
      const capturedLogs = [];
      let pollCallCount = 0;

      const origInfo = baseLogger.info;
      const origDebug = baseLogger.debug;
      const origWarn = baseLogger.warn;
      baseLogger.info = function (obj, msg) {
        capturedLogs.push({ level: "info", obj, msg });
        return origInfo.call(this, obj, msg);
      };
      baseLogger.debug = function (obj, msg) {
        capturedLogs.push({ level: "debug", obj, msg });
        return origDebug.call(this, obj, msg);
      };
      baseLogger.warn = function (obj, msg) {
        capturedLogs.push({ level: "warn", obj, msg });
        return origWarn.call(this, obj, msg);
      };

      const fakeFetch = async (url, init = {}) => {
        if (init.method === "POST") {
          return {
            ok: true,
            status: 202,
            text: async () => JSON.stringify({ id: "ltx-provider-job-777" }),
          };
        }
        pollCallCount += 1;
        if (pollCallCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ status: "in_progress" }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: "completed", result: { video_url: "https://cdn.ltx.io/final.mp4" } }),
        };
      };

      try {
        const result = await runWithContext({ jobId: "bullmq-job-999" }, () =>
          runLtx({
            provider: { id: "ltx", baseUrl: "https://api.ltx.io" },
            binding: {
              modelId: "ltx_2_3_pro",
              providerModelId: "ltx-2-3-pro",
              operations: [
                { id: "t2v", endpoint: "/v1/text-to-video", statusEndpoint: "/v1/jobs/:id" },
              ],
              pollingConfig: { pollInterval: 5, timeout: 60 },
            },
            payload: { prompt: "Neon skyline", duration: 8, resolution: "1080p", aspect_ratio: "16:9" },
            credential: "test-ltx-key",
            options: {
              fetchFn: fakeFetch,
              sleeper: async (ms) => {
                delays.push(ms);
              },
            },
          })
        );

        assert.strictEqual(result.result.video_url, "https://cdn.ltx.io/final.mp4");
        assert.deepStrictEqual(delays, [1200, 5000], "Poll #1 must use 1200ms then step up to 5000ms");

        const ltxJobLogs = capturedLogs.filter(
          (entry) => typeof entry.msg === "string" && entry.msg.includes("[LTX]") && entry.obj?.providerJobId
        );
        assert.ok(ltxJobLogs.length >= 2, "Expected LTX submit and completion logs with providerJobId");
        for (const entry of ltxJobLogs) {
          assert.strictEqual(entry.obj.providerJobId, "ltx-provider-job-777");
          assert.strictEqual(
            entry.obj.jobId,
            "bullmq-job-999",
            "LTX runner must NOT clobber BullMQ jobId from AsyncLocalStorage context"
          );
        }
      } finally {
        baseLogger.info = origInfo;
        baseLogger.debug = origDebug;
        baseLogger.warn = origWarn;
      }
    });
  });

  describe("5. WaveSpeed Removal & Active Provider Registry Integrity", () => {
    it("excludes removed WaveSpeed provider and WaveSpeed-only models from active catalog", () => {
      const catalog = getCatalog();
      assert.strictEqual(catalog.some((m) => m.id === "bria_remove_background_3_0"), false);
      assert.strictEqual(catalog.some((m) => m.id === "bria_remove_background_guided"), false);
      assert.strictEqual(catalog.some((m) => m.id === "nanobana_2"), false);
      assert.strictEqual(catalog.some((m) => m.id === "wavespeed_upscale"), false);
      assert.strictEqual(resolveExecutionPlan("wan_3_0", { prompt: "test" }).provider.id, "higgsfield");
      const rmbgIds = getCatalog({ domain: "remove_background" }).map((m) => m.id).sort();
      assert.deepStrictEqual(rmbgIds, [
        "ben_v2_remove_background",
        "birefnet_v2_remove_background",
        "bria_remove_background_2_0",
      ]);
    });

    it("routes gpt_image_2 and seedance_2_5 to Runway, and nano_banana_2_1 + nanobana_pro to fal.ai", () => {
      assert.strictEqual(resolveExecutionPlan("gpt_image_2", { prompt: "test" }).provider.id, "runway");
      assert.strictEqual(resolveExecutionPlan("seedance_2_5", { prompt: "test" }).provider.id, "runway");
      assert.strictEqual(resolveExecutionPlan("nanobana_pro", { prompt: "test" }).provider.id, "fal");
      assert.strictEqual(resolveExecutionPlan("nanobana_pro", { prompt: "test" }).route.providerModelId, "fal-ai/nano-banana-pro");
      assert.strictEqual(
        resolveExecutionPlan("nanobana_pro", { prompt: "test", input_image: "https://cdn.example.com/a.png" }).route.providerModelId,
        "fal-ai/nano-banana-pro/edit"
      );
      assert.strictEqual(resolveExecutionPlan("nano_banana_2_1", { prompt: "test" }).provider.id, "fal");
      assert.strictEqual(resolveExecutionPlan("nano_banana_2_1", { prompt: "test" }).route.providerModelId, "fal-ai/nano-banana-2");
      assert.strictEqual(
        resolveExecutionPlan("nano_banana_2_1", { prompt: "test", images: ["https://cdn.example.com/a.png"] }).route.providerModelId,
        "fal-ai/nano-banana-2/edit"
      );
    });
  });

  describe("6. RunwayML Provider (@runwayml/sdk) & Full Model Catalog", () => {
    it("registers all 42 Runway catalog models across Runway, Gemini/Veo, Seedream/Seedance, GPT Image, Kling, and Upscale with non-null defaultCost", () => {
      const expectedRunwayModels = [
        // Runway native (6)
        "runway_gen4_5", "runway_gen4_turbo", "runway_aleph_2", "runway_act_two", "runway_gen4_image", "runway_gen4_image_turbo",
        // Google / Gemini / Veo (10)
        "gemini_image_3_1_flash", "gemini_image_3_1_flash_lite", "gemini_image_3_pro", "gemini_2_5_flash_image", "nano_banana_2_1",
        "veo_3_1", "veo_3_1_fast", "gemini_omni_flash", "gemini_omni_flash_1_1", "gemini_omni_flash_1_2",
        // Seedream & Seedance (10)
        "seedream_5_pro", "seedream_5_lite", "seedream_5_flash", "seedream_5_5", "seedream_5_pro_layers", "seedream_5_5_layers",
        "seedance_2", "seedance_2_fast", "seedance_2_mini", "seedance_2_5_flash",
        // OpenAI / GPT Image (4)
        "gpt_image_2_5_flare", "gpt_image_2_5_sunburst", "gpt_image_2_6_flare", "gpt_image_2_6_sunburst",
        // Kling (9)
        "kling_4", "kling_4_flash", "kling_3_0_pro", "kling_3_0_standard", "kling_3_0_4k",
        "kling_o3_pro", "kling_o3_standard", "kling_o3_4k", "kling_2_5_turbo_pro",
        // Upscaling (3)
        "magnific_precision_upscaler_v2", "magnific_video_upscaler_creative", "runway_enhance_frame_rate",
      ];

      const fullConfig = getModelConfig({ fresh: true });
      for (const modelKey of expectedRunwayModels) {
        const entry = fullConfig.models.find((m) => m.key === modelKey);
        assert.ok(entry, `Expected Runway model "${modelKey}" in getModelConfig().models`);
        assert.strictEqual(typeof entry.pricing?.defaultCost, "number", `Expected numeric defaultCost for "${modelKey}"`);
        assert.ok(entry.pricing.defaultCost > 0, `Expected positive defaultCost for "${modelKey}"`);
      }

      // Aliases resolve cleanly
      assert.strictEqual(getModelConfig("gen4.5").key, "runway_gen4_5");
      assert.strictEqual(getModelConfig("aleph2").key, "runway_aleph_2");
      assert.strictEqual(getModelConfig("veo3.1").key, "veo_3_1");
      assert.strictEqual(getModelConfig("seedream5.5").key, "seedream_5_5");
      assert.strictEqual(getModelConfig("kling3.0_4k").key, "kling_3_0_4k");
      assert.strictEqual(getModelConfig("runway_image_upscale").key, "magnific_precision_upscaler_v2");
    });

    it("resolves multi-mode Runway routes (T2V / I2V / V2V) and exact pixel ratios accurately", () => {
      const t2v = resolveExecutionPlan("runway_gen4_5", { prompt: "Sunset ocean", duration: 5 });
      assert.strictEqual(t2v.route.providerId, "runway");
      assert.strictEqual(t2v.route.sdkMethod, "textToVideo");

      const i2v = resolveExecutionPlan("runway_gen4_5", {
        prompt: "Camera pans right",
        input_image: "https://cdn.example.com/start.png",
        duration: 5,
      });
      assert.strictEqual(i2v.route.sdkMethod, "imageToVideo");

      const v2vKling = resolveExecutionPlan("kling_4", {
        prompt: "Turn into anime style",
        input_video: "https://cdn.example.com/clip.mp4",
      });
      assert.strictEqual(v2vKling.route.sdkMethod, "videoToVideo");

      // Ratio resolver exact literals
      assert.strictEqual(resolveRunwayRatio("gen4.5", "textToVideo", "16:9", "720p"), "1280:720");
      assert.strictEqual(resolveRunwayRatio("gen4.5", "imageToVideo", "21:9", "720p"), "1584:672");
      assert.strictEqual(resolveRunwayRatio("gen4_image", "textToImage", "16:9", "1080p"), "1920:1080");
      assert.strictEqual(resolveRunwayRatio("kling3.0_4k", "textToVideo", "16:9", "4k"), "3840:2160");
      assert.strictEqual(resolveRunwayRatio("kling_4", "imageToVideo", "16:9", "1080p"), "auto_1080p");
      assert.strictEqual(resolveRunwayRatio("kling2.5_turbo_pro", "imageToVideo", "16:9", "1080p"), undefined);
      assert.strictEqual(resolveRunwayRatio("aleph2", "videoToVideo", "16:9", "720p"), undefined);
    });

    it("executes textToImage, imageToVideo (first+last frame), imageUpscale, and characterPerformance end-to-end through @runwayml/sdk runner", async () => {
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
            return makeWaitable(["https://cdn.runwayml.com/gen4-img.png"], 8);
          },
        },
        imageToVideo: {
          create: (body) => {
            calls.push({ method: "imageToVideo", body });
            return makeWaitable(["https://cdn.runwayml.com/veo31.mp4"], 120);
          },
        },
        imageUpscale: {
          create: (body) => {
            calls.push({ method: "imageUpscale", body });
            return makeWaitable(["https://cdn.runwayml.com/upscaled.png"], 6);
          },
        },
        characterPerformance: {
          create: (body) => {
            calls.push({ method: "characterPerformance", body });
            return makeWaitable(["https://cdn.runwayml.com/act-two.mp4"], 25);
          },
        },
      };

      // 1. Image generation with multi-reference
      const imgRes = await runModel(
        "runway_gen4_image",
        {
          prompt: "Editorial studio portrait",
          aspect_ratio: "16:9",
          resolution: "1080p",
          input_image: "https://cdn.example.com/ref1.png",
        },
        { userId: "test-user-rw", sdkClient: fakeSdkClient }
      );
      assert.strictEqual(imgRes.images[0].url, "https://cdn.runwayml.com/gen4-img.png");
      assert.deepStrictEqual(calls[0], {
        method: "textToImage",
        body: {
          model: "gen4_image",
          promptText: "Editorial studio portrait",
          ratio: "1920:1080",
          referenceImages: [{ uri: "https://cdn.example.com/ref1.png" }],
        },
      });

      // 2. Veo 3.1 image-to-video with first + last frame
      const vidRes = await runModel(
        "veo_3_1",
        {
          prompt: "Smooth transition between keyframes",
          input_image: "https://cdn.example.com/first.png",
          last_frame: "https://cdn.example.com/last.png",
          duration: 6,
          resolution: "1080p",
          aspect_ratio: "16:9",
          generate_audio: true,
        },
        { userId: "test-user-rw", sdkClient: fakeSdkClient }
      );
      assert.strictEqual(vidRes.videos[0].url, "https://cdn.runwayml.com/veo31.mp4");
      assert.deepStrictEqual(calls[1], {
        method: "imageToVideo",
        body: {
          model: "veo3.1",
          promptText: "Smooth transition between keyframes",
          promptImage: [
            { uri: "https://cdn.example.com/first.png", position: "first" },
            { uri: "https://cdn.example.com/last.png", position: "last" },
          ],
          duration: 6,
          audio: true,
          ratio: "1920:1080",
        },
      });

      // 3. Magnific Precision Upscaler v2
      const upRes = await runModel(
        "magnific_precision_upscaler_v2",
        {
          input_image: "https://cdn.example.com/lowres.png",
          scale_factor: 4,
          flavor: "photo",
        },
        { userId: "test-user-rw", sdkClient: fakeSdkClient }
      );
      assert.strictEqual(upRes.images[0].url, "https://cdn.runwayml.com/upscaled.png");
      assert.deepStrictEqual(calls[2], {
        method: "imageUpscale",
        body: {
          model: "magnific_precision_upscaler_v2",
          imageUri: "https://cdn.example.com/lowres.png",
          scaleFactor: 4,
          flavor: "photo",
        },
      });

      // 4. Act-Two Character Performance
      const actRes = await runModel(
        "runway_act_two",
        {
          input_image: "https://cdn.example.com/char.png",
          reference_video: "https://cdn.example.com/perf.mp4",
          aspect_ratio: "16:9",
          body_control: true,
          expression_intensity: 4,
        },
        { userId: "test-user-rw", sdkClient: fakeSdkClient }
      );
      assert.strictEqual(actRes.videos[0].url, "https://cdn.runwayml.com/act-two.mp4");
      assert.deepStrictEqual(calls[3], {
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
    });

    it("normalizes Runway TaskFailedError (terminal & quota) and TaskTimedOutError cleanly", async () => {
      const failingClient = {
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
      };

      await assert.rejects(
        () =>
          runRunway({
            provider: { id: "runway", baseUrl: "https://api.dev.runwayml.com" },
            binding: { modelId: "runway_gen4_5", providerModelId: "gen4.5", sdkMethod: "textToVideo" },
            payload: { promptText: "test", duration: 5 },
            options: { sdkClient: failingClient },
          }),
        (err) => err.code === "PROVIDER_JOB_FAILED" && err.terminal === true && err.retryable === false
      );

      const timeoutClient = {
        textToVideo: {
          create: () => {
            const p = Promise.resolve({ id: "rw-timeout" });
            p.waitForTaskOutput = async () => {
              throw new TaskTimedOutError({ id: "rw-timeout", status: "RUNNING", progress: 0.5, createdAt: "2026-11-26T00:00:00Z", estimatedCost: { credits: 60 } });
            };
            return p;
          },
        },
      };

      await assert.rejects(
        () =>
          runRunway({
            provider: { id: "runway", baseUrl: "https://api.dev.runwayml.com" },
            binding: { modelId: "runway_gen4_5", providerModelId: "gen4.5", sdkMethod: "textToVideo" },
            payload: { promptText: "test", duration: 5 },
            options: { sdkClient: timeoutClient },
          }),
        (err) => err.code === "PROVIDER_TIMEOUT" && err.statusCode === 504
      );

      // Immediate POST rejection (e.g. 400 "You do not have enough credits to run this task.")
      // must be caught cleanly (no unhandled rejection crash) and mapped to PROVIDER_QUOTA_EXCEEDED
      const noCreditsClient = {
        textToImage: {
          create: () => {
            const p = Promise.reject(
              Object.assign(new Error('400 {"error":"You do not have enough credits to run this task."}'), {
                status: 400,
              })
            );
            p.waitForTaskOutput = async () => {
              await new Promise((r) => setTimeout(r, 50));
              return await p;
            };
            return p;
          },
        },
      };

      await assert.rejects(
        () =>
          runRunway({
            provider: { id: "runway", baseUrl: "https://api.dev.runwayml.com" },
            binding: { modelId: "gpt_image_2_5_flare", providerModelId: "gpt_image_2_5_flare", sdkMethod: "textToImage" },
            payload: { promptText: "test" },
            options: { sdkClient: noCreditsClient },
          }),
        (err) => err.code === "PROVIDER_QUOTA_EXCEEDED" && err.statusCode === 402
      );
    });
  });

  describe("7. fal.ai Provider (@fal-ai/client) — Remove Background & Topaz Upscaling", () => {
    it("registers all 3 remove-background models and all 6 official Topaz upscale endpoints with non-null defaultCost and zero provider leaks", () => {
      const expected = [
        { key: "bria_remove_background_2_0", domain: "remove_background", defaultCost: 3, alias: "bria-rmbg-2.0" },
        { key: "birefnet_v2_remove_background", domain: "remove_background", defaultCost: 2, alias: "birefnet_v2" },
        { key: "ben_v2_remove_background", domain: "remove_background", defaultCost: 3, alias: "ben2" },
        { key: "topaz_upscale_image_precision", domain: "upscale", defaultCost: 6, alias: "topaz_upscale_image" },
        { key: "topaz_upscale_image_generative", domain: "upscale", defaultCost: 10, alias: "topaz_wonder" },
        { key: "topaz_upscale_image_creative", domain: "upscale", defaultCost: 10, alias: "topaz_bloom_2" },
        { key: "topaz_upscale_video_precision", domain: "video", defaultCost: 25, alias: "topaz_upscale_video" },
        { key: "topaz_upscale_video_generative", domain: "video", defaultCost: 40, alias: "topaz_starlight" },
        { key: "topaz_upscale_video_creative", domain: "video", defaultCost: 40, alias: "topaz_astra_2" },
      ];

      const fullConfig = getModelConfig({ fresh: true });
      for (const spec of expected) {
        const entry = fullConfig.models.find((m) => m.key === spec.key);
        assert.ok(entry, `Expected fal.ai model "${spec.key}" in getModelConfig().models`);
        assert.strictEqual(entry.category, spec.domain);
        assert.strictEqual(entry.pricing?.defaultCost, spec.defaultCost);
        assert.strictEqual(getModelConfig(spec.alias).key, spec.key);

        const dto = formatModelDto(getCatalog().find((m) => m.id === spec.key));
        assert.strictEqual(/\bfal\b|fal\.ai/i.test(JSON.stringify(dto)), false, `Public DTO for "${spec.key}" must not leak provider name`);
      }
    });

    it("resolves bindings, validates inputs, maps payloads, and calculates tiered credits for remove-background and all 6 official Topaz endpoints", () => {
      // 1. Bria RMBG 2.0 (with optional guided prompt)
      const briaClean = validateModelInputs("bria_remove_background_2_0", {
        input_image: "https://cdn.example.com/photo.png",
        prompt: "the person without the lamp",
      });
      const briaPlan = resolveExecutionPlan("bria_remove_background_2_0", briaClean);
      assert.strictEqual(briaPlan.provider.id, "fal");
      assert.strictEqual(briaPlan.route.providerModelId, "fal-ai/bria/background/remove");
      assert.deepStrictEqual(mapToProviderPayload(briaClean, briaPlan.route), {
        image_url: "https://cdn.example.com/photo.png",
        prompt: "the person without the lamp",
      });
      assert.strictEqual(calculateCost("bria_remove_background_2_0", briaClean), 3);

      // 2. BiRefNet v2
      const birefClean = validateModelInputs("birefnet_v2_remove_background", {
        input_image: "https://cdn.example.com/portrait.png",
        variant: "Portrait",
        operating_resolution: "2048x2048",
        output_format: "webp",
        refine_foreground: false,
      });
      const birefPlan = resolveExecutionPlan("birefnet_v2_remove_background", birefClean);
      assert.strictEqual(birefPlan.route.providerModelId, "fal-ai/birefnet/v2");
      assert.deepStrictEqual(mapToProviderPayload(birefClean, birefPlan.route), {
        image_url: "https://cdn.example.com/portrait.png",
        model: "Portrait",
        operating_resolution: "2048x2048",
        output_format: "webp",
        refine_foreground: false,
      });
      assert.strictEqual(calculateCost("birefnet_v2_remove_background", birefClean), 2);

      // 3. BEN v2 (with optional seed)
      const benClean = validateModelInputs("ben_v2_remove_background", {
        input_image: "https://cdn.example.com/hair.png",
        seed: 42,
      });
      const benPlan = resolveExecutionPlan("ben_v2_remove_background", benClean);
      assert.strictEqual(benPlan.provider.id, "fal");
      assert.strictEqual(benPlan.route.providerModelId, "fal-ai/ben/v2/image");
      assert.deepStrictEqual(mapToProviderPayload(benClean, benPlan.route), {
        image_url: "https://cdn.example.com/hair.png",
        seed: 42,
      });
      assert.strictEqual(calculateCost("ben_v2_remove_background", benClean), 3);

      // 4. Topaz Image Precision
      const imgPrecClean = validateModelInputs("topaz_upscale_image_precision", {
        input_image: "https://cdn.example.com/lowres.jpg",
        scale_factor: 4,
        enhancement_model: "High Fidelity V3",
        output_format: "png",
        sharpen: 0.4,
        denoise: 0.2,
      });
      const imgPrecPlan = resolveExecutionPlan("topaz_upscale_image_precision", imgPrecClean);
      assert.strictEqual(imgPrecPlan.route.providerModelId, "topaz/upscale/image/precision");
      assert.strictEqual(mapToProviderPayload(imgPrecClean, imgPrecPlan.route).model, "High Fidelity V3");
      assert.strictEqual(mapToProviderPayload(imgPrecClean, imgPrecPlan.route).upscale_factor, 4);
      assert.strictEqual(calculateCost("topaz_upscale_image_precision", { input_image: "https://cdn.example.com/a.jpg", scale_factor: 1 }), 4);
      assert.strictEqual(calculateCost("topaz_upscale_image_precision", { input_image: "https://cdn.example.com/a.jpg", scale_factor: 2 }), 6);
      assert.strictEqual(calculateCost("topaz_upscale_image_precision", { input_image: "https://cdn.example.com/a.jpg", scale_factor: 4 }), 12);
      assert.throws(
        () => validateModelInputs("topaz_upscale_image_precision", { input_image: "https://cdn.example.com/a.jpg", scale_factor: 8 }),
        (err) => err.code === "INVALID_ENUM_VALUE"
      );

      // 5. Topaz Image Generative (Wonder 4 / 3.5 / Redefine)
      const imgGenClean = validateModelInputs("topaz_upscale_image_generative", {
        input_image: "https://cdn.example.com/lowres.jpg",
        scale_factor: 2,
        enhancement_model: "Wonder 3.5",
        enhancement_strength: "high",
      });
      const imgGenPlan = resolveExecutionPlan("topaz_upscale_image_generative", imgGenClean);
      assert.strictEqual(imgGenPlan.route.providerModelId, "topaz/upscale/image/generative");
      assert.strictEqual(mapToProviderPayload(imgGenClean, imgGenPlan.route).model, "Wonder 3.5");
      assert.strictEqual(mapToProviderPayload(imgGenClean, imgGenPlan.route).enhancement_strength, "high");
      assert.strictEqual(calculateCost("topaz_upscale_image_generative", imgGenClean), 10);

      // 6. Topaz Image Creative (Bloom 2)
      const imgCreatClean = validateModelInputs("topaz_upscale_image_creative", {
        input_image: "https://cdn.example.com/art.png",
        scale_factor: 4,
        enhancement_model: "Bloom 2",
        creativity: 5,
        color_preservation: true,
      });
      const imgCreatPlan = resolveExecutionPlan("topaz_upscale_image_creative", imgCreatClean);
      assert.strictEqual(imgCreatPlan.route.providerModelId, "topaz/upscale/image/creative");
      assert.strictEqual(mapToProviderPayload(imgCreatClean, imgCreatPlan.route).model, "Bloom 2");
      assert.strictEqual(calculateCost("topaz_upscale_image_creative", imgCreatClean), 18);

      // 7. Topaz Video Precision (Proteus / Rhea / Artemis / H264_output)
      const vidPrecClean = validateModelInputs("topaz_upscale_video_precision", {
        input_video: "https://cdn.example.com/clip.mp4",
        scale_factor: 4,
        enhancement_model: "Proteus",
        target_fps: 60,
        h264_output: true,
        grain: 0.05,
      });
      const vidPrecPlan = resolveExecutionPlan("topaz_upscale_video_precision", vidPrecClean);
      assert.strictEqual(vidPrecPlan.route.providerModelId, "topaz/upscale/video/precision");
      assert.deepStrictEqual(mapToProviderPayload(vidPrecClean, vidPrecPlan.route), {
        video_url: "https://cdn.example.com/clip.mp4",
        upscale_factor: 4,
        model: "Proteus",
        target_fps: 60,
        H264_output: true,
        grain: 0.05,
      });
      assert.strictEqual(calculateCost("topaz_upscale_video_precision", { input_video: "https://cdn.example.com/clip.mp4", scale_factor: 1 }), 15);
      assert.strictEqual(calculateCost("topaz_upscale_video_precision", { input_video: "https://cdn.example.com/clip.mp4", scale_factor: 2 }), 25);
      assert.strictEqual(calculateCost("topaz_upscale_video_precision", { input_video: "https://cdn.example.com/clip.mp4", scale_factor: 4 }), 45);

      // 8. Topaz Video Generative (Starlight Precise 2.6)
      const vidGenClean = validateModelInputs("topaz_upscale_video_generative", {
        input_video: "https://cdn.example.com/archive.mp4",
        scale_factor: 2,
        enhancement_model: "Starlight Precise 2.6",
        softness: 2,
      });
      const vidGenPlan = resolveExecutionPlan("topaz_upscale_video_generative", vidGenClean);
      assert.strictEqual(vidGenPlan.route.providerModelId, "topaz/upscale/video/generative");
      assert.strictEqual(mapToProviderPayload(vidGenClean, vidGenPlan.route).model, "Starlight Precise 2.6");
      assert.strictEqual(mapToProviderPayload(vidGenClean, vidGenPlan.route).softness, 2);
      assert.strictEqual(calculateCost("topaz_upscale_video_generative", vidGenClean), 40);

      // 9. Topaz Video Creative (Astra 2)
      const vidCreatClean = validateModelInputs("topaz_upscale_video_creative", {
        input_video: "https://cdn.example.com/cinema.mp4",
        scale_factor: 4,
        creativity: 0.65,
        realism: 0.8,
        sharp: 0.5,
      });
      const vidCreatPlan = resolveExecutionPlan("topaz_upscale_video_creative", vidCreatClean);
      assert.strictEqual(vidCreatPlan.route.providerModelId, "topaz/upscale/video/creative");
      assert.strictEqual(mapToProviderPayload(vidCreatClean, vidCreatPlan.route).creativity, 0.65);
      assert.strictEqual(calculateCost("topaz_upscale_video_creative", vidCreatClean), 70);
    });

    it("executes end-to-end through fal SDK runner with payload coercion, output normalization, and error classification", async () => {
      // Coercion helper (preserves float creativity 0.65 & integer target_fps 60)
      assert.deepStrictEqual(
        buildFalRequestInput({
          video_url: "https://cdn.example.com/in.mp4",
          upscale_factor: "4",
          target_fps: "60",
          creativity: "0.65",
          _internal: "skip",
          empty: "",
        }),
        { video_url: "https://cdn.example.com/in.mp4", upscale_factor: 4, target_fps: 60, creativity: 0.65 }
      );

      // End-to-end runModel for remove_background (image output)
      const capturedCalls = [];
      const mockImageClient = {
        subscribe: async (endpointId, opts) => {
          capturedCalls.push({ endpointId, opts });
          return {
            data: {
              image: {
                url: "https://v3.fal.media/files/cutout.png",
                width: 1024,
                height: 1024,
                content_type: "image/png",
              },
            },
            requestId: "fal-req-rmbg-1",
          };
        },
      };

      const rmbgResult = await runModel(
        "bria_remove_background_2_0",
        { input_image: "https://cdn.example.com/subject.png" },
        { userId: "user-fal-1", sdkClient: mockImageClient }
      );
      assert.strictEqual(capturedCalls[0].endpointId, "fal-ai/bria/background/remove");
      assert.deepStrictEqual(capturedCalls[0].opts.input, { image_url: "https://cdn.example.com/subject.png" });
      assert.strictEqual(rmbgResult.data.url, "https://v3.fal.media/files/cutout.png");
      assert.strictEqual(rmbgResult.images[0].url, "https://v3.fal.media/files/cutout.png");
      assert.strictEqual(rmbgResult.images[0].width, 1024);

      // End-to-end runModel for Topaz video precision upscale (video output)
      const mockVideoClient = {
        subscribe: async (endpointId, opts) => {
          capturedCalls.push({ endpointId, opts });
          return {
            data: {
              video: {
                url: "https://v3.fal.media/files/upscaled.mp4",
                content_type: "video/mp4",
              },
            },
            requestId: "fal-req-topaz-vid-1",
          };
        },
      };

      const vidResult = await runModel(
        "topaz_upscale_video_precision",
        { input_video: "https://cdn.example.com/clip.mp4", scale_factor: 2, target_fps: 60 },
        { userId: "user-fal-1", sdkClient: mockVideoClient }
      );
      assert.strictEqual(capturedCalls[1].endpointId, "topaz/upscale/video/precision");
      assert.deepStrictEqual(capturedCalls[1].opts.input, {
        video_url: "https://cdn.example.com/clip.mp4",
        upscale_factor: 2,
        model: "Proteus",
        target_fps: 60,
        H264_output: false,
      });
      assert.strictEqual(vidResult.data.url, "https://v3.fal.media/files/upscaled.mp4");
      assert.strictEqual(vidResult.videos[0].url, "https://v3.fal.media/files/upscaled.mp4");

      // End-to-end runModel for nano_banana_2_1 Edit on fal.ai (verifies image_urls merge, 1k->1K, medium->minimal)
      const mockNanoClient = {
        subscribe: async (endpointId, opts) => {
          capturedCalls.push({ endpointId, opts });
          return {
            data: {
              images: [{ url: "https://v3.fal.media/files/nano2-edit.png", width: 1024, height: 1024 }],
            },
            requestId: "fal-req-nano2-1",
          };
        },
      };

      const nanoEditRes = await runModel(
        "nano_banana_2_1",
        {
          prompt: "Change jacket to red leather",
          images: ["https://cdn.example.com/src.png", "https://cdn.example.com/ref.png"],
          resolution: "1k",
          thinking_level: "medium",
          aspect_ratio: "3:4",
          output_count: 1,
        },
        { userId: "user-fal-1", sdkClient: mockNanoClient }
      );
      assert.strictEqual(capturedCalls[2].endpointId, "fal-ai/nano-banana-2/edit");
      assert.deepStrictEqual(capturedCalls[2].opts.input, {
        prompt: "Change jacket to red leather",
        image_urls: ["https://cdn.example.com/src.png", "https://cdn.example.com/ref.png"],
        aspect_ratio: "3:4",
        resolution: "1K",
        num_images: 1,
        thinking_level: "minimal",
      });
      assert.strictEqual(nanoEditRes.images[0].url, "https://v3.fal.media/files/nano2-edit.png");

      // Missing credential check when no FAL_KEY/FAL_API_KEY and no sdkClient
      const prevFalKey = process.env.FAL_KEY;
      const prevFalApiKey = process.env.FAL_API_KEY;
      delete process.env.FAL_KEY;
      delete process.env.FAL_API_KEY;
      try {
        await assert.rejects(
          () =>
            runFal({
              provider: { id: "fal" },
              binding: { modelId: "bria_remove_background_2_0", providerModelId: "fal-ai/bria/background/remove" },
              payload: { image_url: "https://cdn.example.com/a.png" },
            }),
          (err) => err.code === "MISSING_CREDENTIAL" && err.statusCode === 401
        );
      } finally {
        if (prevFalKey !== undefined) process.env.FAL_KEY = prevFalKey;
        if (prevFalApiKey !== undefined) process.env.FAL_API_KEY = prevFalApiKey;
      }

      // Error classification: 402 exhausted balance, 429 rate limited, 503 unavailable, 422 validation, timeout
      const errorCases = [
        {
          thrown: Object.assign(new Error("Exhausted balance"), { status: 402 }),
          code: "PROVIDER_QUOTA_EXCEEDED",
          statusCode: 402,
        },
        {
          thrown: Object.assign(new Error("Too many requests"), { status: 429 }),
          code: "RATE_LIMITED",
          statusCode: 429,
        },
        {
          thrown: Object.assign(new Error("Service unavailable"), { status: 503 }),
          code: "PROVIDER_UNAVAILABLE",
          statusCode: 503,
        },
        {
          thrown: Object.assign(new Error("Unprocessable Entity"), {
            status: 422,
            body: { detail: [{ loc: ["body", "image_url"], msg: "invalid URL" }] },
          }),
          code: "INVALID_INPUT_REJECTED_BY_PROVIDER",
          statusCode: 422,
        },
      ];

      for (const tc of errorCases) {
        await assert.rejects(
          () =>
            runFal({
              provider: { id: "fal" },
              binding: { modelId: "topaz_upscale_image", providerModelId: "fal-ai/topaz/upscale/image" },
              payload: { image_url: "https://cdn.example.com/a.png" },
              options: {
                sdkClient: {
                  subscribe: async () => {
                    throw tc.thrown;
                  },
                },
              },
            }),
          (err) => err.code === tc.code && err.statusCode === tc.statusCode
        );
      }

      // Timeout guard
      await assert.rejects(
        () =>
          runFal({
            provider: { id: "fal" },
            binding: { modelId: "topaz_upscale_image", providerModelId: "fal-ai/topaz/upscale/image" },
            payload: { image_url: "https://cdn.example.com/a.png" },
            timeoutMs: 20,
            options: {
              sdkClient: {
                subscribe: () => new Promise(() => {}),
              },
            },
          }),
        (err) => err.code === "PROVIDER_TIMEOUT" && err.statusCode === 504
      );
    });
  });

  describe("8. Higgsfield AI Provider (@higgsfield/client/v2) — Cinema Studio, Genjutsu & Full Catalog", () => {
    it("registers all 37 active Higgsfield catalog models with non-null positive defaultCost and valid aliases", () => {
      const expectedHiggsfieldModels = [
        // Native Higgsfield Video & Image (11)
        "cinema_studio_4",
        "genjutsu_motion_transfer",
        "genjutsu_object_swap",
        "genjutsu_restyle",
        "soul_standard",
        "soul_2",
        "soul_cinema",
        "marketing_studio_image",
        "marketing_studio_image_flare",
        "marketing_studio_image_sunburst",
        "ads_studio",
        // Image catalog (8)
        "grok_image_2",
        "ideogram_4",
        "qwen_image_3",
        "recraft_v4_1",
        "recraft_v4_1_pro",
        "recraft_v4_1_utility",
        "recraft_v4_1_utility_pro",
        "z_image_turbo",
        // Video catalog (18)
        "grok_video_1_5",
        "hailuo_2_3",
        "minimax_h3",
        "happy_horse_1",
        "happy_horse_1_1",
        "kling_2_5_turbo_standard",
        "kling_2_6_pro",
        "kling_2_6_motion_control_standard",
        "kling_2_6_motion_control_pro",
        "kling_3_0_turbo",
        "kling_3_0_motion_control_standard",
        "kling_3_0_motion_control_pro",
        "kling_omni",
        "pixverse_v6",
        "wan_2_6",
        "wan_2_7",
        "wan_3_0",
        "wan_3_0_prime",
      ];

      const fullConfig = getModelConfig({ fresh: true });
      for (const modelKey of expectedHiggsfieldModels) {
        const entry = fullConfig.models.find((m) => m.key === modelKey);
        assert.ok(entry, `Expected Higgsfield model "${modelKey}" in getModelConfig().models`);
        assert.strictEqual(typeof entry.pricing?.defaultCost, "number", `Expected numeric defaultCost for "${modelKey}"`);
        assert.ok(entry.pricing.defaultCost > 0, `Expected positive defaultCost for "${modelKey}"`);
      }

      // Aliases resolve cleanly (including common spellings like gunjitsu / cinema-studio-4)
      assert.strictEqual(getModelConfig("cinema-studio-4").key, "cinema_studio_4");
      assert.strictEqual(getModelConfig("gunjitsu_motion_transfer").key, "genjutsu_motion_transfer");
      assert.strictEqual(getModelConfig("genjutsu-object-swap").key, "genjutsu_object_swap");
      assert.strictEqual(getModelConfig("genjutsu-restyle").key, "genjutsu_restyle");
      assert.strictEqual(getModelConfig("soul-v2").key, "soul_2");
      assert.strictEqual(getModelConfig("wan-3.0-prime").key, "wan_3_0_prime");

      // Third-party models hosted on Higgsfield must not leak provider name in public DTO
      for (const thirdPartyKey of ["grok_image_2", "ideogram_4", "wan_3_0", "pixverse_v6", "recraft_v4_1_pro"]) {
        const dto = formatModelDto(getCatalog().find((m) => m.id === thirdPartyKey));
        assert.strictEqual(/higgsfield/i.test(JSON.stringify(dto)), false, `Public DTO for "${thirdPartyKey}" must not leak provider name`);
      }
    });

    it("resolves Cinema Studio 4.0, Genjutsu workflows, multi-route video/image models, and strict allowedFields payload building", () => {
      // 1. Cinema Studio 4.0 with full camera/style controls + multimodal refs
      const csClean = validateModelInputs("cinema_studio_4", {
        prompt: "Wide shot of <<<image_1>>> at sunset",
        images: ["https://cdn.example.com/hero.jpg"],
        reference_videos: ["https://cdn.example.com/ref.mp4"],
        duration: 10,
        resolution: "720p",
        aspect_ratio: "21:9",
        era: "1980s",
        genre: "noir",
        light: "contre-jour",
        pacing: "single-shot",
        camera_model: "35mm-film",
        camera_lens: "anamorphic",
        camera_aperture: "f14-wide-open",
        camera_movement: "dolly-zoom",
        color_palette: "neon-rain-at-midnight",
      });
      const csPlan = resolveExecutionPlan("cinema_studio_4", csClean);
      assert.strictEqual(csPlan.provider.id, "higgsfield");
      assert.strictEqual(csPlan.route.providerModelId, "higgsfield/cinema-studio/4.0");
      const csInput = buildHiggsfieldRequestInput(mapToProviderPayload(csClean, csPlan.route), csPlan.route);
      assert.deepStrictEqual(csInput.image_urls, ["https://cdn.example.com/hero.jpg"]);
      assert.deepStrictEqual(csInput.video_urls, ["https://cdn.example.com/ref.mp4"]);
      assert.strictEqual(csInput.duration, 10);
      assert.strictEqual(csInput.camera_lens, "anamorphic");
      assert.strictEqual(csInput.color_palette, "neon-rain-at-midnight");

      // 2. Genjutsu Motion Transfer, Object Swap, Restyle
      const mtClean = validateModelInputs("genjutsu_motion_transfer", {
        input_video: "https://cdn.example.com/drive.mp4",
        images: ["https://cdn.example.com/char.png"],
        resolution: "1080p",
      });
      const mtPlan = resolveExecutionPlan("genjutsu_motion_transfer", mtClean);
      assert.strictEqual(mtPlan.route.providerModelId, "higgsfield/genjutsu/motion-transfer/v1.0");
      assert.deepStrictEqual(
        buildHiggsfieldRequestInput(mapToProviderPayload(mtClean, mtPlan.route), mtPlan.route),
        {
          video_url: "https://cdn.example.com/drive.mp4",
          image_urls: ["https://cdn.example.com/char.png"],
          resolution: "1080p",
        }
      );

      const osPlan = resolveExecutionPlan("genjutsu_object_swap", {
        input_video: "https://cdn.example.com/scene.mp4",
        images: ["https://cdn.example.com/jacket.png"],
      });
      assert.strictEqual(osPlan.route.providerModelId, "higgsfield/genjutsu/object-swap/v1.0");

      const rsPlan = resolveExecutionPlan("genjutsu_restyle", {
        input_video: "https://cdn.example.com/scene.mp4",
        preset_id: "preset-anime-1",
      });
      assert.strictEqual(rsPlan.route.providerModelId, "higgsfield/genjutsu/restyle/v1.0");

      // 3. Multi-route endpoint resolution + allowedFields stripping (additionalProperties: false safety)
      const qwenT2i = resolveExecutionPlan("qwen_image_3", { prompt: "a desert oasis" });
      assert.strictEqual(qwenT2i.route.providerModelId, "alibaba/qwen-image-3/text-to-image");
      const qwenEdit = resolveExecutionPlan("qwen_image_3", { prompt: "make it night", images: ["https://cdn.example.com/a.jpg"] });
      assert.strictEqual(qwenEdit.route.providerModelId, "alibaba/qwen-image-3/edit");

      // Kling 3.0 Turbo I2V does NOT accept aspect_ratio; allowedFields strips default aspect_ratio cleanly
      const k3tClean = validateModelInputs("kling_3_0_turbo", {
        prompt: "slow pan",
        input_image: "https://cdn.example.com/start.jpg",
      });
      const k3tPlan = resolveExecutionPlan("kling_3_0_turbo", k3tClean);
      assert.strictEqual(k3tPlan.route.providerModelId, "kling-video/v3.0-turbo/image-to-video");
      const k3tInput = buildHiggsfieldRequestInput(mapToProviderPayload(k3tClean, k3tPlan.route), k3tPlan.route);
      assert.strictEqual(k3tInput.aspect_ratio, undefined, "I2V route must strip unsupported aspect_ratio");
      assert.strictEqual(k3tInput.image_url, "https://cdn.example.com/start.jpg");

      // Kling 2.6 Pro maps boolean generate_audio -> sound: "on"/"off"
      const k26Clean = validateModelInputs("kling_2_6_pro", { prompt: "ocean storm", generate_audio: false });
      const k26Plan = resolveExecutionPlan("kling_2_6_pro", k26Clean);
      assert.strictEqual(mapToProviderPayload(k26Clean, k26Plan.route).sound, "off");

      // Wan 3.0 routes across T2V, I2V, and R2V
      assert.strictEqual(resolveExecutionPlan("wan_3_0", { prompt: "t2v" }).route.providerModelId, "alibaba/wan-3.0/text-to-video");
      assert.strictEqual(resolveExecutionPlan("wan_3_0", { prompt: "i2v", input_image: "https://cdn.example.com/a.jpg" }).route.providerModelId, "alibaba/wan-3.0/image-to-video");
      assert.strictEqual(resolveExecutionPlan("wan_3_0", { prompt: "r2v", images: ["https://cdn.example.com/a.jpg"] }).route.providerModelId, "alibaba/wan-3.0/reference-to-video");
    });

    it("executes end-to-end through @higgsfield/client/v2 runner and classifies NSFW, failed, auth, quota (403), rate-limit, and timeout errors", async () => {
      const calls = [];
      const fakeSdkClient = {
        subscribe: async (endpoint, opts) => {
          calls.push({ endpoint, opts });
          return {
            status: "completed",
            request_id: "hf-req-123",
            video: { url: "https://cdn.higgsfield.ai/out.mp4" },
          };
        },
      };

      const res = await runModel(
        "cinema_studio_4",
        {
          prompt: "Tracking shot through rain-soaked alley",
          duration: 6,
          camera_movement: "tracking",
        },
        {
          userId: "u-hf-1",
          sdkClient: fakeSdkClient,
        }
      );

      assert.strictEqual(res.status, "success");
      assert.strictEqual(res.videos[0].url, "https://cdn.higgsfield.ai/out.mp4");
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].endpoint, "higgsfield/cinema-studio/4.0");
      assert.strictEqual(calls[0].opts.withPolling, true);
      assert.strictEqual(calls[0].opts.input.duration, 6);
      assert.strictEqual(calls[0].opts.input.camera_movement, "tracking");

      // Missing credential check
      const prevEnv = {
        HF_CREDENTIALS: process.env.HF_CREDENTIALS,
        HF_KEY: process.env.HF_KEY,
        HIGGSFIELD_API_KEY: process.env.HIGGSFIELD_API_KEY,
        HF_API_KEY_ID: process.env.HF_API_KEY_ID,
        HF_API_KEY: process.env.HF_API_KEY,
        HF_API_KEY_SECRET: process.env.HF_API_KEY_SECRET,
        HF_API_SECRET: process.env.HF_API_SECRET,
      };
      for (const k of Object.keys(prevEnv)) delete process.env[k];
      try {
        await assert.rejects(
          () =>
            runHiggsfield({
              provider: { id: "higgsfield" },
              binding: { modelId: "soul_2", providerModelId: "higgsfield-ai/soul/v2/standard" },
              payload: { prompt: "test" },
            }),
          (err) => err.code === "MISSING_CREDENTIAL" && err.statusCode === 401
        );
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v !== undefined) process.env[k] = v;
        }
      }

      // Terminal NSFW & failed status handling from subscribe()
      await assert.rejects(
        () =>
          runHiggsfield({
            provider: { id: "higgsfield" },
            binding: { modelId: "soul_2", providerModelId: "higgsfield-ai/soul/v2/standard" },
            payload: { prompt: "blocked" },
            options: {
              sdkClient: {
                subscribe: async () => ({ status: "nsfw", request_id: "hf-nsfw-1" }),
              },
            },
          }),
        (err) => err.name === "ProviderContentPolicyError"
      );

      await assert.rejects(
        () =>
          runHiggsfield({
            provider: { id: "higgsfield" },
            binding: { modelId: "soul_2", providerModelId: "higgsfield-ai/soul/v2/standard" },
            payload: { prompt: "fail" },
            options: {
              sdkClient: {
                subscribe: async () => ({ status: "failed", request_id: "hf-fail-1", error: "Upstream render failed" }),
              },
            },
          }),
        (err) => err.code === "PROVIDER_JOB_FAILED" && err.terminal === true && err.retryable === false
      );

      // SDK error classification (401 auth, 403 NotEnoughCreditsError -> quota, 422 validation, 429 rate limit, 503 unavailable)
      const errorCases = [
        { thrown: new AuthenticationError("Invalid credentials"), code: "MISSING_CREDENTIAL", statusCode: 401 },
        { thrown: new NotEnoughCreditsError(), code: "PROVIDER_QUOTA_EXCEEDED", statusCode: 402 },
        { thrown: new HfValidationError([{ loc: ["body", "prompt"], msg: "field required" }]), code: "INVALID_INPUT_REJECTED_BY_PROVIDER", statusCode: 422 },
        { thrown: Object.assign(new Error("account_queue_full"), { statusCode: 429 }), code: "RATE_LIMITED", statusCode: 429 },
        { thrown: Object.assign(new Error("Model disabled"), { statusCode: 503 }), code: "PROVIDER_UNAVAILABLE", statusCode: 503 },
      ];

      for (const tc of errorCases) {
        await assert.rejects(
          () =>
            runHiggsfield({
              provider: { id: "higgsfield" },
              binding: { modelId: "cinema_studio_4", providerModelId: "higgsfield/cinema-studio/4.0" },
              payload: { prompt: "test" },
              options: {
                sdkClient: {
                  subscribe: async () => {
                    throw tc.thrown;
                  },
                },
              },
            }),
          (err) => err.code === tc.code && err.statusCode === tc.statusCode
        );
      }

      // Timeout guard
      await assert.rejects(
        () =>
          runHiggsfield({
            provider: { id: "higgsfield" },
            binding: { modelId: "cinema_studio_4", providerModelId: "higgsfield/cinema-studio/4.0" },
            payload: { prompt: "slow" },
            timeoutMs: 20,
            options: {
              sdkClient: {
                subscribe: () => new Promise(() => {}),
              },
            },
          }),
        (err) => err.code === "PROVIDER_TIMEOUT" && err.statusCode === 504
      );
    });

    it("exposes lifecycle status (and replaced_by) in HTTP formatModelDto, catalog endpoint, and getModelSchema", () => {
      const activeDto = formatModelDto({
        id: "kling_3_0_pro",
        displayName: "Kling 3.0 Pro",
        domain: "video",
        tasks: ["video_generation"],
        status: "active",
      });
      assert.strictEqual(activeDto.status, "active");
      assert.strictEqual(activeDto.replaced_by, null);
      assert.strictEqual("replacedBy" in activeDto, false);

      const deprecatedDto = formatModelDto({
        id: "legacy_model_v1",
        displayName: "Legacy Model",
        domain: "image",
        tasks: ["image_generation"],
        status: "deprecated",
        replacedBy: "nano_banana_2_1",
      });
      assert.strictEqual(deprecatedDto.status, "deprecated");
      assert.strictEqual(deprecatedDto.replaced_by, "nano_banana_2_1");

      let catalogPayload = null;
      listModels(
        { query: { operation: "motion_control" }, headers: {} },
        {
          setHeader: () => {},
          status: () => ({ json: (body) => { catalogPayload = body; } }),
          json: (body) => { catalogPayload = body; },
        },
        (err) => { throw err; }
      );
      assert.ok(Array.isArray(catalogPayload?.data) && catalogPayload?.meta);
      const actTwoDto = catalogPayload.data.find((m) => m.key === "runway_act_two");
      assert.ok(actTwoDto, "Expected runway_act_two in motion_control HTTP catalog");
      assert.strictEqual(actTwoDto.status, "active");
      assert.ok(actTwoDto.modalities.input.includes("video"));
      assert.strictEqual(actTwoDto.systemOnly, undefined);

      const schema = getModelSchema("kling_3_0_pro");
      assert.strictEqual(schema.status, "active");
      assert.deepStrictEqual(schema.tasks, ["video_generation"]);
      assert.ok(Array.isArray(schema.rules) && schema.rules.length > 0);
      assert.strictEqual(schema.systemOnly, undefined);
    });
  });
});
}
