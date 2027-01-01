/**
 * Public-Seam Behavioral Tests for `models.schema@1` Base Node.
 *
 * Strictly Rule R20 compliant: imports ONLY `#flow-engine/tools`, `#models/tools`,
 * `node:*`, and `tests/helpers/*`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getCatalog, getModelSchema, validateModelInputs } from "#models/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

describe("Flow Engine Base Node: models.schema@1", () => {
  it("exposes models.schema@1 publicly in listNodeTypes() with dynamic model options from #models/tools", async () => {
    const { engine } = createTestFlowEngine({
      models: { getCatalog, getModelSchema, validateModelInputs },
    });

    const nodes = await engine.listNodeTypes();
    const schemaNode = nodes.find((n) => n.name === "models.schema");
    assert.ok(schemaNode, "models.schema must be exposed publicly in listNodeTypes()");
    assert.equal(schemaNode.version, 1);
    assert.equal(schemaNode.visibility, "public");
    assert.equal(schemaNode.layer, "base");
    assert.equal(schemaNode.category, "models");

    const modelProp = schemaNode.properties.find((p) => p.key === "model");
    assert.ok(modelProp);
    assert.equal(modelProp.type, "model_select");
    assert.equal(modelProp.required, true);
    assert.ok(Array.isArray(modelProp.options) && modelProp.options.length > 20);
    assert.ok(modelProp.options.some((o) => o.value === "veo_3_1" && o.domain === "video"));
  });

  it("returns canonical metadata and dynamic supports flags for real catalog models", async () => {
    const { engine } = createTestFlowEngine({
      models: { getCatalog, getModelSchema, validateModelInputs },
    });

    const flow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "inspect",
          type: "models.schema",
          typeVersion: 1,
          params: { model: "{{ $trigger.model }}" },
        },
      ],
      connections: {},
    };

    const veo = await engine.runFlow({ userId: "u-1", flow, input: { model: "veo_3_1" } });
    assert.equal(veo.status, "completed");
    assert.equal(veo.finalOutput.inspect.id, "veo_3_1");
    assert.equal(veo.finalOutput.inspect.domain, "video");
    assert.equal(veo.finalOutput.inspect.modelStatus, "active");
    assert.equal(veo.finalOutput.inspect.status, "completed");
    assert.equal(veo.finalOutput.inspect.supports.input_image, true);
    assert.equal(veo.finalOutput.inspect.supports.last_frame, true);
    assert.equal(veo.finalOutput.inspect.supports.referenceImages, false);
    assert.equal(veo.finalOutput.inspect.supports.referenceVideos, false);
    assert.equal(veo.finalOutput.inspect.supports.referenceAudio, false);

    const wan = await engine.runFlow({ userId: "u-1", flow, input: { model: "wan_3_0" } });
    assert.equal(wan.status, "completed");
    assert.equal(wan.finalOutput.inspect.supports.input_image, true);
    assert.equal(wan.finalOutput.inspect.supports.last_frame, true);
    assert.equal(wan.finalOutput.inspect.supports.referenceImages, true);
    assert.equal(wan.finalOutput.inspect.supports.referenceVideos, true);
    assert.equal(wan.finalOutput.inspect.supports.referenceAudio, true);
    assert.ok(wan.finalOutput.inspect.parameterKeys.includes("images"));
    assert.equal(wan.finalOutput.inspect.parameters.images.max, 10);

    const actTwo = await engine.runFlow({ userId: "u-1", flow, input: { model: "runway_act_two" } });
    assert.equal(actTwo.status, "completed");
    assert.equal(actTwo.finalOutput.inspect.supports.reference_video, true);
    assert.equal(actTwo.finalOutput.inspect.supports.referenceVideos, true);
    assert.equal(actTwo.finalOutput.inspect.supports.last_frame, undefined);
  });

  it("enforces allowedDomains, requireActive, missing models, and missing models port fail-closed", async () => {
    const fakeModels = {
      getModelSchema(id) {
        if (id === "maint_video") {
          return {
            id: "maint_video",
            displayName: "Maint Video",
            domain: "video",
            status: "maintenance",
            parameters: { prompt: { type: "string", required: true } },
          };
        }
        return getModelSchema(id);
      },
    };
    const { engine } = createTestFlowEngine({ models: fakeModels });

    // 1. allowedDomains mismatch (image model rejected when only video allowed)
    const domainMismatch = await engine.runFlow({
      userId: "u-1",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "inspect",
            type: "models.schema",
            typeVersion: 1,
            params: { model: "z_image_turbo", allowedDomains: ["video"] },
          },
        ],
        connections: {},
      },
    });
    assert.equal(domainMismatch.status, "failed");
    assert.equal(domainMismatch.errorSummary.code, "FLOW_MODEL_DOMAIN_MISMATCH");

    // 2. Inactive model rejected by default (requireActive: true), allowed when requireActive: false
    const inactiveRejected = await engine.runFlow({
      userId: "u-1",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "inspect",
            type: "models.schema",
            typeVersion: 1,
            params: { model: "maint_video" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(inactiveRejected.status, "failed");
    assert.equal(inactiveRejected.errorSummary.code, "FLOW_MODEL_INVALID");

    const inactiveAllowed = await engine.runFlow({
      userId: "u-1",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "inspect",
            type: "models.schema",
            typeVersion: 1,
            params: { model: "maint_video", requireActive: false },
          },
        ],
        connections: {},
      },
    });
    assert.equal(inactiveAllowed.status, "completed");
    assert.equal(inactiveAllowed.finalOutput.inspect.modelStatus, "maintenance");

    // 3. Unknown model -> FLOW_MODEL_NOT_FOUND
    const unknown = await engine.runFlow({
      userId: "u-1",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "inspect",
            type: "models.schema",
            typeVersion: 1,
            params: { model: "nonexistent_video_999" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(unknown.status, "failed");
    assert.equal(unknown.errorSummary.code, "FLOW_MODEL_NOT_FOUND");

    // 4. Missing models port -> FLOW_MODELS_PORT_UNAVAILABLE
    const { engine: noModelsEngine } = createTestFlowEngine({ models: null });
    const noPort = await noModelsEngine.runFlow({
      userId: "u-1",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "inspect",
            type: "models.schema",
            typeVersion: 1,
            params: { model: "veo_3_1" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(noPort.status, "failed");
    assert.equal(noPort.errorSummary.code, "FLOW_MODELS_PORT_UNAVAILABLE");

    // 5. Fallback to getCatalog when getModelSchema is omitted
    const { engine: catalogOnlyEngine } = createTestFlowEngine({
      models: {
        getCatalog: () => [
          {
            id: "custom_vid",
            displayName: "Custom Video",
            domain: "video",
            status: "active",
            canonicalInputs: {
              prompt: { type: "string", required: true },
              input_image: { type: "string", required: false },
            },
          },
        ],
      },
    });
    const fallbackRes = await catalogOnlyEngine.runFlow({
      userId: "u-1",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "inspect",
            type: "models.schema",
            typeVersion: 1,
            params: { model: "custom_vid", allowedDomains: ["video"] },
          },
        ],
        connections: {},
      },
    });
    assert.equal(fallbackRes.status, "completed");
    assert.deepEqual(fallbackRes.finalOutput.inspect.requiredInputs, ["prompt"]);
    assert.equal(fallbackRes.finalOutput.inspect.supports.input_image, true);
    assert.equal(fallbackRes.finalOutput.inspect.supports.referenceImages, false);
  });
});
