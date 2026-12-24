/**
 * Universal manifest & registry invariants verified strictly through public seams
 * (#models/tools and #models/api). Zero hardcoded manifest counts or provider-specific lists.
 * Strictly obeys ADR-0020 / Rule R20: zero internal/ imports, zero fs reads.
 *
 * NOTE on reloadRegistry(): `#models/tools#reloadRegistry()` takes zero arguments and always
 * reloads the real manifests directory. Therefore synthetic invalid manifests placed in
 * `os.tmpdir()` cannot be exercised through the public seam without adding an optional
 * rootDir parameter (deferred; not bypassed via internal/ imports).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import Ajv2020 from "ajv/dist/2020.js";
import {
  getCatalog,
  getModelConfig,
  getModelSchema,
  reloadRegistry,
} from "#models/tools";
import modelsRouter from "#models/api";
import { buildTestApp, startTestServer } from "../../helpers/testHttpServer.js";

const JSON_SCHEMA_DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

const ALLOWED_DOMAINS = new Set(["image", "video", "llm", "upscale", "remove_background"]);
const ALLOWED_TASKS = new Set([
  "image_generation",
  "image_upscale",
  "remove_background",
  "image_layers",
  "ads_studio",
  "video_generation",
  "video_upscale",
  "video_edit",
  "motion_control",
  "cinema_studio",
  "llm",
]);
const ALLOWED_BADGES = new Set(["PRO", "FAST", "ULTRA", "RECOMMENDED"]);
const ALLOWED_STATUSES = new Set(["active", "beta", "maintenance", "deprecated", "disabled"]);

const FORBIDDEN_DTO_FIELDS = [
  "providerId",
  "providerModelId",
  "bindingId",
  "endpoint",
  "routeId",
  "routes",
  "operations",
  "capabilities",
  "canonicalInputs",
  "activeProviders",
  "providers",
];

const PROVIDER_BRAND_LEAK_RE = /\b(wavespeed|runwayml|fal\.ai|fal\.run|fal\.media|providerField|providerId|bindingId|valueMap)\b/i;

describe("System 2: Universal Manifest & Registry Invariants (#models/tools & #models/api)", () => {
  let srv;
  let ajv;

  before(async () => {
    ajv = new Ajv2020({ strict: false });
    const app = buildTestApp({ routers: [["/v1/models", modelsRouter]] });
    srv = await startTestServer(app);
  });

  after(async () => {
    if (srv) await srv.close();
  });

  it("every loaded manifest satisfies closed-vocabulary domain, tasks, badge, status, modalities, and zero DTO leaks", () => {
    const fullCatalog = getCatalog({ includeSystem: true });
    assert.ok(Array.isArray(fullCatalog) && fullCatalog.length > 0, "Expected non-empty catalog");

    const seenIds = new Set();
    for (const entry of fullCatalog) {
      assert.ok(entry.id && typeof entry.id === "string", "Manifest entry must declare string id");
      assert.equal(seenIds.has(entry.id), false, `Duplicate model id "${entry.id}" in catalog`);
      seenIds.add(entry.id);

      assert.ok(ALLOWED_DOMAINS.has(entry.domain), `Invalid domain "${entry.domain}" on "${entry.id}"`);
      assert.ok(Array.isArray(entry.tasks) && entry.tasks.length > 0, `"${entry.id}" must declare non-empty tasks`);
      for (const task of entry.tasks) {
        assert.ok(ALLOWED_TASKS.has(task), `"${entry.id}" declares disallowed task "${task}"`);
      }

      if (entry.badge !== null) {
        assert.ok(ALLOWED_BADGES.has(entry.badge), `"${entry.id}" declares non-normalized badge "${entry.badge}"`);
      }
      assert.ok(ALLOWED_STATUSES.has(entry.status), `"${entry.id}" declares disallowed status "${entry.status}"`);

      assert.ok(
        entry.modalities && Array.isArray(entry.modalities.input) && Array.isArray(entry.modalities.output),
        `"${entry.id}" must expose modalities.{input,output} arrays`
      );
      assert.ok(Array.isArray(entry.requiredInputs), `"${entry.id}" must expose requiredInputs array`);

      for (const field of FORBIDDEN_DTO_FIELDS) {
        assert.strictEqual(entry[field], undefined, `Catalog entry "${entry.id}" leaked forbidden field "${field}"`);
      }

      assert.ok(entry.parameters && typeof entry.parameters === "object");
      for (const [paramName, paramDef] of Object.entries(entry.parameters)) {
        assert.strictEqual(paramDef.providerField, undefined, `Parameter "${paramName}" on "${entry.id}" leaked providerField`);
      }

      // Public schema DTO stays free of provider/binding metadata
      const schemaDto = getModelSchema(entry.id);
      assert.ok(schemaDto && typeof schemaDto.parameters === "object");
      assert.strictEqual(schemaDto.systemOnly, undefined);
      assert.strictEqual(schemaDto.providerId, undefined);
      assert.strictEqual(schemaDto.bindings, undefined);
      for (const [pName, pDef] of Object.entries(schemaDto.parameters)) {
        assert.strictEqual(pDef.providerField, undefined, `Schema param "${pName}" on "${entry.id}" leaked providerField`);
        assert.strictEqual(pDef.bindingId, undefined, `Schema param "${pName}" on "${entry.id}" leaked bindingId`);
      }
    }
  });

  it("public catalog excludes systemOnly models, exposes positive defaultCost on active entries, and leaks zero provider brands", () => {
    const publicCatalog = getCatalog();
    const fullCatalog = getCatalog({ includeSystem: true });
    assert.ok(publicCatalog.length > 0);
    assert.ok(publicCatalog.length < fullCatalog.length, "Expected systemOnly models to be hidden from default getCatalog()");

    const thirdPartyHiggsfieldKeys = new Set(["grok_image_2", "ideogram_4", "wan_3_0", "pixverse_v6", "recraft_v4_1_pro"]);

    for (const entry of publicCatalog) {
      assert.equal(entry.tasks.includes("llm"), false, `Public catalog must not expose LLM model "${entry.id}"`);
      assert.equal(PROVIDER_BRAND_LEAK_RE.test(JSON.stringify(entry)), false, `Public entry "${entry.id}" leaked provider brand`);
      if (thirdPartyHiggsfieldKeys.has(entry.id)) {
        assert.equal(/higgsfield/i.test(JSON.stringify(entry)), false, `Third-party model "${entry.id}" leaked provider name`);
      }
      if (entry.status === "active") {
        assert.ok(
          typeof entry.defaultCost === "number" && entry.defaultCost > 0,
          `Active public model "${entry.id}" must have positive numeric defaultCost (got ${entry.defaultCost})`
        );
      }
    }
  });

  it("every public model serves a valid Draft 2020-12 JSON Schema via HTTP with additionalProperties: false and zero leaks", async () => {
    const publicCatalog = getCatalog();
    for (const entry of publicCatalog) {
      const res = await srv.fetchJson(`/v1/models/${encodeURIComponent(entry.id)}/schema`);
      assert.equal(res.status, 200, `Schema HTTP 200 expected for "${entry.id}"`);
      const schema = res.body?.data?.input_schema;
      assert.equal(schema?.$schema, JSON_SCHEMA_DRAFT_2020_12, `${entry.id}: wrong $schema`);
      assert.equal(schema?.type, "object", `${entry.id}: root type must be object`);
      assert.equal(schema?.additionalProperties, false, `${entry.id}: must forbid additionalProperties`);
      assert.ok(ajv.validateSchema(schema), `${entry.id}: failed Draft 2020-12 meta-schema validation`);
      ajv.compile(schema);
      assert.equal(
        PROVIDER_BRAND_LEAK_RE.test(JSON.stringify(schema)),
        false,
        `${entry.id}: JSON Schema leaked internal provider/binding metadata`
      );
    }
  });

  it("task filters cleanly separate video_upscale, cinema_studio, and video_generation, and deleted WaveSpeed models stay absent", () => {
    const upscaleIds = new Set(getCatalog({ task: "video_upscale" }).map((m) => m.id));
    const cinemaIds = new Set(getCatalog({ task: "cinema_studio" }).map((m) => m.id));
    const videoGenIds = new Set(getCatalog({ task: "video_generation" }).map((m) => m.id));

    assert.ok(upscaleIds.size > 0);
    assert.ok(cinemaIds.size > 0);
    assert.ok(videoGenIds.size > 0);

    for (const id of upscaleIds) {
      assert.equal(videoGenIds.has(id), false, `video_upscale "${id}" leaked into video_generation`);
      assert.equal(cinemaIds.has(id), false, `video_upscale "${id}" leaked into cinema_studio`);
    }
    for (const id of cinemaIds) {
      assert.equal(videoGenIds.has(id), false, `cinema_studio "${id}" leaked into video_generation`);
    }

    const rmbgIds = getCatalog({ domain: "remove_background" }).map((m) => m.id).sort();
    assert.deepStrictEqual(rmbgIds, [
      "ben_v2_remove_background",
      "birefnet_v2_remove_background",
      "bria_remove_background_2_0",
    ]);

    const catalogIds = new Set(getCatalog({ includeSystem: true }).map((m) => m.id));
    for (const removed of ["bria_remove_background_3_0", "bria_remove_background_guided", "wavespeed_upscale"]) {
      assert.equal(catalogIds.has(removed), false, `Removed model "${removed}" must not appear in catalog`);
    }
  });

  it("accurately derives input/output modalities and requiredInputs across representative models", () => {
    const byId = new Map(getCatalog().map((m) => [m.id, m]));

    const kling = byId.get("kling_3_0_pro");
    assert.ok(kling);
    assert.deepStrictEqual(kling.modalities.output, ["video", "audio"]);
    assert.ok(kling.modalities.input.includes("text"));
    assert.ok(kling.modalities.input.includes("image"));
    assert.ok(kling.requiredInputs.includes("prompt"));

    const runwayTurbo = byId.get("runway_gen4_turbo");
    assert.ok(runwayTurbo);
    assert.ok(runwayTurbo.requiredInputs.includes("input_image"));
    assert.deepStrictEqual(runwayTurbo.modalities.output, ["video"]);

    const topazVideo = byId.get("topaz_upscale_video_creative");
    assert.ok(topazVideo);
    assert.deepStrictEqual([...topazVideo.modalities.input].sort(), ["text", "video"]);
    assert.deepStrictEqual(topazVideo.modalities.output, ["video"]);
    assert.ok(topazVideo.requiredInputs.includes("input_video"));
    assert.strictEqual(topazVideo.badge, "PRO");

    const actTwo = byId.get("runway_act_two");
    assert.ok(actTwo);
    assert.ok(actTwo.modalities.input.includes("video"));
    assert.ok(actTwo.requiredInputs.includes("reference_video"));
  });

  it("reloadRegistry() returns a non-leaking summary DTO and invalidates getModelConfig() cache", () => {
    const beforeReload = getModelConfig();
    const stats = reloadRegistry();
    const afterReload = getModelConfig();

    assert.strictEqual(stats.reloaded, true);
    assert.ok(typeof stats.models === "number" && stats.models > 0);
    assert.strictEqual(stats.providers, undefined);
    assert.strictEqual(stats.bindings, undefined);
    assert.notStrictEqual(beforeReload, afterReload, "reloadRegistry() must invalidate cached getModelConfig()");
  });
});
