/**
 * Public HTTP API boundary tests for System 2: Models Management (#models/api).
 * Mounts the real modelsRouter under /v1/models with real v1Headers & v1ErrorHandler.
 * Strictly obeys ADR-0020 / Rule R20: zero internal/ imports, zero fs reads.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import Ajv2020 from "ajv/dist/2020.js";
import modelsRouter from "#models/api";
import { buildTestApp, startTestServer } from "../../helpers/testHttpServer.js";

const JSON_SCHEMA_DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";
const PROVIDER_LEAK_RE =
  /\b(wavespeed|higgsfield|runwayml|fal\.ai|fal\.run|fal\.media|providerField|providerId|bindingId|valueMap)\b/i;

function isSnakeCaseKey(key) {
  return /^[a-z0-9_]+$/.test(key);
}

describe("System 2: Models HTTP API (#models/api — /v1/models)", () => {
  let srv;
  let ajv;

  before(async () => {
    ajv = new Ajv2020({ strict: false });
    const app = buildTestApp({
      routers: [["/v1/models", modelsRouter]],
    });
    srv = await startTestServer(app);
  });

  after(async () => {
    if (srv) await srv.close();
  });

  it("exposes ONLY the 4 canonical /v1/models routes", () => {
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

  it("returns canonical 404 route_not_found for retired legacy routes", async () => {
    const retired = [
      { method: "GET", path: "/v1/models/nano_banana_2_1/text_to_image/schema" },
      { method: "POST", path: "/v1/models/nano_banana_2_1/text_to_image/estimate-price", json: {} },
      { method: "POST", path: "/v1/models/nano_banana_2_1/estimate-price", json: { resolution: "2k" } },
      { method: "POST", path: "/v1/models/admin/reload", json: {} },
    ];

    for (const spec of retired) {
      const res = await srv.fetchJson(spec.path, { method: spec.method, json: spec.json });
      assert.equal(res.status, 404, `Expected 404 for retired route ${spec.method} ${spec.path}`);
      assert.equal(res.body?.error?.type, "not_found_error");
      assert.equal(res.body?.error?.code, "route_not_found");
    }
  });

  it("GET /v1/models supports Cache-Control, weak ETag / 304, snake_case DTOs, cursor pagination, and excludes systemOnly LLMs", async () => {
    const res = await srv.fetchJson("/v1/models");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=300");
    const etag = res.headers.get("etag");
    assert.ok(etag && etag.startsWith('W/"'), `Expected weak ETag, got ${etag}`);

    // Matching ETag -> 304 Not Modified with empty body
    const notModified = await srv.fetchJson("/v1/models", {
      headers: { "If-None-Match": etag },
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.text, "");
    assert.equal(notModified.headers.get("etag"), etag);

    // Mismatched ETag -> 200 fresh response
    const fresh = await srv.fetchJson("/v1/models", {
      headers: { "If-None-Match": 'W/"mismatch-etag"' },
    });
    assert.equal(fresh.status, 200);

    const body = res.body;
    assert.equal(body.success, undefined);
    assert.equal(body.grouped, undefined);
    assert.equal(body.byTask, undefined);
    assert.ok(Array.isArray(body.data));
    assert.equal(body.meta.limit, 50);
    assert.ok(typeof body.meta.total === "number" && body.meta.total > 0);

    // Iterate every page using limit=15 to verify cursor pagination completeness and ASCII ordering
    const allModels = [];
    let cursor = null;
    let totalExpected = null;
    do {
      const qs = cursor ? `?limit=15&cursor=${encodeURIComponent(cursor)}` : "?limit=15";
      const pageRes = await srv.fetchJson(`/v1/models${qs}`);
      assert.equal(pageRes.status, 200);
      if (totalExpected === null) totalExpected = pageRes.body.meta.total;
      assert.equal(pageRes.body.meta.limit, 15);
      assert.equal(pageRes.body.meta.total, totalExpected);
      allModels.push(...pageRes.body.data);
      cursor = pageRes.body.meta.next_cursor;
      if (cursor === null) {
        assert.equal(pageRes.body.meta.has_more, false);
      } else {
        assert.equal(pageRes.body.meta.has_more, true);
      }
    } while (cursor);

    assert.equal(allModels.length, totalExpected);
    assert.equal(new Set(allModels.map((m) => m.key)).size, totalExpected, "Cursor pagination must not duplicate or drop models");

    for (let i = 1; i < allModels.length; i++) {
      assert.ok(allModels[i - 1].key < allModels[i].key, "Catalog must be sorted deterministically by ASCII key");
    }

    const expectedKeys = [
      "key",
      "display_name",
      "description",
      "modality",
      "modalities",
      "operations",
      "tags",
      "status",
      "replaced_by",
      "pricing",
      "capabilities",
      "required_inputs",
      "version",
      "schema_url",
      "estimate_url",
    ].sort();

    for (const m of allModels) {
      assert.deepStrictEqual(Object.keys(m).sort(), expectedKeys, `Unexpected keys on DTO for "${m.key}"`);
      assert.ok(Object.keys(m).every(isSnakeCaseKey), `DTO keys must be snake_case on "${m.key}"`);
      assert.notEqual(m.key, "gemini_2_0_flash");
      assert.notEqual(m.key, "gemini_3_1_flash_lite");
      assert.equal(m.operations.includes("llm"), false);
      assert.equal(m.pricing.fixedPrice, undefined);
      assert.equal(m.pricing.defaultCost, undefined);
      assert.equal(m.parameters, undefined);
      assert.equal(m.rules, undefined);
      assert.equal(m.providerId, undefined);
      assert.equal(m.activeProviders, undefined);
      assert.equal(m.providers, undefined);
      assert.equal(m.schema_url, `/v1/models/${encodeURIComponent(m.key)}/schema`);
      assert.equal(m.estimate_url, `/v1/models/${encodeURIComponent(m.key)}/estimate`);
    }
  });

  it("GET /v1/models enforces 3-axis filters (modality, input_modality, operation, tag, q, status)", async () => {
    const audioOut = await srv.fetchJson("/v1/models?modality=audio&limit=100");
    assert.equal(audioOut.status, 200);
    assert.ok(audioOut.body.data.length > 0);
    assert.ok(audioOut.body.data.some((m) => m.key === "kling_3_0_pro"));
    for (const m of audioOut.body.data) {
      assert.ok(m.modalities.output.includes("audio"));
    }

    const videoIn = await srv.fetchJson("/v1/models?input_modality=video&limit=100");
    assert.equal(videoIn.status, 200);
    assert.ok(videoIn.body.data.some((m) => m.key === "runway_act_two"));
    for (const m of videoIn.body.data) {
      assert.ok(m.modalities.input.includes("video"));
    }

    const upscale = await srv.fetchJson("/v1/models?operation=video_upscale&limit=100");
    assert.equal(upscale.status, 200);
    assert.ok(upscale.body.data.length > 0);
    for (const m of upscale.body.data) {
      assert.ok(m.operations.includes("video_upscale"));
    }
    assert.equal(upscale.body.data.some((m) => m.key === "kling_3_0_pro"), false);

    const motion = await srv.fetchJson("/v1/models?operation=motion_control&limit=100");
    assert.equal(motion.status, 200);
    assert.ok(motion.body.data.some((m) => m.key === "runway_act_two"));

    // systemOnly LLMs remain hidden even with operation=llm&status=all
    const llm = await srv.fetchJson("/v1/models?operation=llm&status=all");
    assert.equal(llm.status, 200);
    assert.equal(llm.body.data.length, 0);
    assert.equal(llm.body.meta.total, 0);

    // Case-insensitive tag filter
    const tagRes = await srv.fetchJson("/v1/models?tag=PRO&limit=100");
    assert.equal(tagRes.status, 200);
    assert.ok(tagRes.body.data.some((m) => m.key === "cinema_studio_4"));
    for (const m of tagRes.body.data) {
      assert.ok(m.tags.includes("pro"));
    }

    // Case-insensitive substring q search over key, display_name, description
    const qRes = await srv.fetchJson("/v1/models?q=CINEMA&limit=100");
    assert.equal(qRes.status, 200);
    assert.ok(qRes.body.data.some((m) => m.key === "cinema_studio_4"));
    for (const m of qRes.body.data) {
      const hay = `${m.key} ${m.display_name} ${m.description}`.toLowerCase();
      assert.ok(hay.includes("cinema"));
    }

    // Allowed status filters return matching records cleanly
    for (const status of ["active", "beta", "deprecated", "all"]) {
      const stRes = await srv.fetchJson(`/v1/models?status=${status}&limit=100`);
      assert.equal(stRes.status, 200);
      assert.ok(Array.isArray(stRes.body.data));
      if (status !== "all") {
        for (const m of stRes.body.data) {
          assert.equal(m.status, status);
        }
      }
    }
  });

  it("GET /v1/models rejects tampered cursors (400 invalid_cursor) and invalid query params (400 invalid_parameter)", async () => {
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
      const res = await srv.fetchJson(`/v1/models?cursor=${encodeURIComponent(bad)}`);
      assert.equal(res.status, 400, `Expected 400 for tampered cursor ${bad}`);
      assert.equal(res.body?.error?.type, "validation_error");
      assert.equal(res.body?.error?.code, "invalid_cursor");
      assert.equal(res.body?.error?.param, "cursor");
    }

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
      const res = await srv.fetchJson(`/v1/models${qs}`);
      assert.equal(res.status, 400, `Expected 400 for query ${qs}`);
      assert.equal(res.body?.error?.type, "validation_error");
      assert.equal(res.body?.error?.code, "invalid_parameter");
    }
  });

  it("GET /v1/models/:key resolves canonical IDs & aliases with sanitized details + ETag/304, and hides systemOnly/unknown models", async () => {
    const aliasRes = await srv.fetchJson("/v1/models/gpt-image-2");
    assert.equal(aliasRes.status, 200);
    assert.equal(aliasRes.headers.get("cache-control"), "public, max-age=300");
    const etag = aliasRes.headers.get("etag");
    assert.ok(etag && etag.startsWith('W/"'));

    const alias304 = await srv.fetchJson("/v1/models/gpt-image-2", {
      headers: { "If-None-Match": etag },
    });
    assert.equal(alias304.status, 304);

    const detail = aliasRes.body.data;
    assert.equal(detail.key, "gpt_image_2");
    assert.ok(detail.operations.includes("image_generation"));
    assert.ok(detail.modalities.output.includes("image"));
    assert.ok(Array.isArray(detail.required_inputs));
    assert.ok(detail.parameters?.prompt);
    assert.equal(detail.parameters.prompt.providerField, undefined);
    assert.ok(Array.isArray(detail.rules));
    assert.equal(detail.providerId, undefined);
    assert.equal(detail.providers, undefined);
    assert.equal(detail.replacedBy, undefined);

    // kling_3_0_pro includes auto-injected conditional rule (last_frame -> input_image)
    const klingRes = await srv.fetchJson("/v1/models/kling_3_0_pro");
    assert.equal(klingRes.status, 200);
    assert.ok(Array.isArray(klingRes.body.data.rules) && klingRes.body.data.rules.length > 0);
    assert.equal(klingRes.body.data.systemOnly, undefined);

    // systemOnly & unknown keys -> 404 model_not_found without available[] or provider leaks
    for (const missingKey of ["gemini_2_0_flash", "gemini_3_1_flash_lite", "nonexistent_model_xyz", "fal-secret-model"]) {
      const res = await srv.fetchJson(`/v1/models/${missingKey}`);
      assert.equal(res.status, 404, `Expected 404 for ${missingKey}`);
      assert.equal(res.body?.error?.type, "not_found_error");
      assert.equal(res.body?.error?.code, "model_not_found");
      assert.equal(res.body?.available, undefined, "404 must NOT dump available[]");
      assert.equal(res.body?.error?.details?.available, undefined);
      assert.equal(/\bfal\b|wavespeed|higgsfield|runwayml/i.test(res.body?.error?.message || ""), false);
    }
  });

  it("GET /v1/models/:key/schema returns valid Draft 2020-12 JSON Schema (+ ETag/304) compiled with Ajv 2020", async () => {
    const res = await srv.fetchJson("/v1/models/kling_3_0_pro/schema");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=300");
    const etag = res.headers.get("etag");
    assert.ok(etag && etag.startsWith('W/"'));

    const res304 = await srv.fetchJson("/v1/models/kling_3_0_pro/schema", {
      headers: { "If-None-Match": etag },
    });
    assert.equal(res304.status, 304);

    assert.equal(res.body.data.model, "kling_3_0_pro");
    assert.equal(res.body.data.version, "1.0.0");
    const klingSchema = res.body.data.input_schema;
    assert.equal(klingSchema.$schema, JSON_SCHEMA_DRAFT_2020_12);
    assert.equal(klingSchema.type, "object");
    assert.equal(klingSchema.additionalProperties, false);
    assert.deepStrictEqual(klingSchema.required, ["prompt"]);
    assert.deepStrictEqual(klingSchema.properties.input_image["x-openart-resource-types"], ["asset", "media"]);
    assert.deepStrictEqual(klingSchema.properties.last_frame["x-openart-resource-types"], ["asset", "media"]);
    assert.equal(klingSchema.properties.prompt["x-openart-resource-types"], undefined);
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

    // systemOnly model -> 404 model_not_found
    const internalRes = await srv.fetchJson("/v1/models/gemini_3_1_flash_lite/schema");
    assert.equal(internalRes.status, 404);
    assert.equal(internalRes.body?.error?.code, "model_not_found");
  });

  it("POST /v1/models/:key/estimate quotes with omitted required prompt, validates inputs/rules, and scrubs provider leaks", async () => {
    // 1. Omitted required prompt -> internal placeholder must not leak into normalized_input
    const noPrompt = await srv.fetchJson("/v1/models/nano_banana_2_1/estimate", {
      method: "POST",
      json: { input: { resolution: "4k" } },
    });
    assert.equal(noPrompt.status, 200);
    assert.equal(noPrompt.body.data.model, "nano_banana_2_1");
    assert.equal(noPrompt.body.data.credits, 28);
    assert.equal(noPrompt.body.data.currency, "credits");
    assert.equal(noPrompt.body.data.pricing_version, "fixed_retail");
    assert.equal(noPrompt.body.data.manifest_version, "1.0.0");
    assert.equal(noPrompt.body.data.normalized_input.resolution, "4k");
    assert.equal(noPrompt.body.data.normalized_input.prompt, undefined);
    assert.equal(noPrompt.body.data.planIdentity, undefined);
    assert.equal(PROVIDER_LEAK_RE.test(JSON.stringify(noPrompt.body)), false);

    // 2. Explicit prompt preserved + alias resolution (gpt-image-2 -> gpt_image_2)
    const aliasEst = await srv.fetchJson("/v1/models/gpt-image-2/estimate", {
      method: "POST",
      json: { input: { prompt: "Sunset portrait", resolution: "2k", quality: "high" } },
    });
    assert.equal(aliasEst.status, 200);
    assert.equal(aliasEst.body.data.model, "gpt_image_2");
    assert.equal(aliasEst.body.data.credits, 36);
    assert.equal(aliasEst.body.data.normalized_input.prompt, "Sunset portrait");
    assert.equal(aliasEst.body.data.normalized_input.resolution, "2k");
    assert.equal(aliasEst.body.data.normalized_input.quality, "high");

    // 3. Invalid request body (missing { input } wrapper or non-object input) -> 400 invalid_parameter
    const badBody = await srv.fetchJson("/v1/models/nano_banana_2_1/estimate", {
      method: "POST",
      json: { resolution: "4k" },
    });
    assert.equal(badBody.status, 400);
    assert.equal(badBody.body?.error?.code, "invalid_parameter");

    const badInputType = await srv.fetchJson("/v1/models/nano_banana_2_1/estimate", {
      method: "POST",
      json: { input: "not-an-object" },
    });
    assert.equal(badInputType.status, 400);
    assert.equal(badInputType.body?.error?.code, "invalid_parameter");

    // 4. Invalid enum -> 400 invalid_enum_value
    const badEnum = await srv.fetchJson("/v1/models/nano_banana_2_1/estimate", {
      method: "POST",
      json: { input: { resolution: "8k" } },
    });
    assert.equal(badEnum.status, 400);
    assert.equal(badEnum.body?.error?.code, "invalid_enum_value");
    assert.equal(badEnum.body?.error?.param, "resolution");

    // 5. Unknown param named after provider must not leak provider name in error message
    const leakParam = await srv.fetchJson("/v1/models/nano_banana_2_1/estimate", {
      method: "POST",
      json: { input: { fal: "probe" } },
    });
    assert.equal(leakParam.status, 400);
    assert.equal(/\bfal\b/i.test(leakParam.body?.error?.message || ""), false);

    // 6. Conditional rule failure (last_frame without input_image) -> 400
    const ruleFail = await srv.fetchJson("/v1/models/kling_3_0_pro/estimate", {
      method: "POST",
      json: { input: { last_frame: "https://cdn.example.com/end.png" } },
    });
    assert.equal(ruleFail.status, 400);
    assert.equal(ruleFail.body?.error?.type, "validation_error");
    assert.equal(ruleFail.body?.error?.param, "input_image");

    // 7. systemOnly model -> 404 model_not_found
    const internalEst = await srv.fetchJson("/v1/models/gemini_3_1_flash_lite/estimate", {
      method: "POST",
      json: { input: { prompt: "internal probe" } },
    });
    assert.equal(internalEst.status, 404);
    assert.equal(internalEst.body?.error?.code, "model_not_found");
  });
});
