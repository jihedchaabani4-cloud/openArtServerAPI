/**
 * Public-seam tests for `core.if@1` (n8n-style Conditional Branching Public Base Node)
 * and FlowExecutor multi-output port routing + cascading branch skipping.
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `#models/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FlowValidationError } from "#flow-engine/tools";
import { getCatalog, getModelSchema, validateModelInputs } from "#models/tools";
import { createTestFlowEngine, createFakeWorkspacePort } from "../../helpers/flowEngineFakes.js";

function makeIfBranchFlow(ifParams) {
  return {
    schemaVersion: 1,
    nodes: [
      { id: "n_if", type: "core.if", typeVersion: 1, params: ifParams },
      { id: "n_true", type: "core.text", typeVersion: 1, params: { text: "branch:true" } },
      { id: "n_false", type: "core.text", typeVersion: 1, params: { text: "branch:false" } },
    ],
    connections: {
      n_if: {
        main: [
          [{ node: "n_true", type: "main", index: 0 }],
          [{ node: "n_false", type: "main", index: 0 }],
        ],
      },
    },
  };
}

describe("System 7: Flow Engine — core.if@1 Conditional Branching Base Node", () => {
  describe("1. Catalog contract", () => {
    it("exposes core.if@1 publicly as a base node with 2 outputs (true/false) and conditions/combinator/options params", async () => {
      const { engine } = createTestFlowEngine();
      const nodes = await engine.listNodeTypes();
      const ifNode = nodes.find((n) => n.name === "core.if");

      assert.ok(ifNode, "core.if must be registered in public node catalog");
      assert.equal(ifNode.version, 1);
      assert.equal(ifNode.visibility, "public");
      assert.equal(ifNode.layer, "base");
      assert.equal(ifNode.category, "core");
      assert.deepEqual(
        ifNode.outputs.map((o) => o.key),
        ["true", "false"]
      );
      assert.deepEqual(
        ifNode.properties.map((p) => p.key),
        ["conditions", "combinator", "options"]
      );
    });
  });

  describe("2. Real multi-step branch routing, pass-through $json, and cascading skip", () => {
    it("routes media.image -> core.if -> (true: upscale -> save_hd | false: save_direct), passing $json unchanged and skipping inactive branch completely", async () => {
      const makeHarness = () => {
        const modelCalls = [];
        const workspace = createFakeWorkspacePort();
        const { engine } = createTestFlowEngine({
          workspace,
          models: {
            getCatalog,
            getModelSchema,
            validateModelInputs,
            async runModel(req) {
              modelCalls.push(req.modelId);
              if (req.modelId === "z_image_turbo") {
                return { images: [{ url: "https://cdn.provider/raw-1k.png" }], durationMs: 50 };
              }
              if (req.modelId === "magnific_precision_upscaler_v2") {
                return { images: [{ url: "https://cdn.provider/upscaled-4x.png" }], durationMs: 120 };
              }
              throw new Error(`Unexpected model ${req.modelId}`);
            },
          },
        });
        return { engine, modelCalls, workspace };
      };

      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_img",
            type: "media.image",
            typeVersion: 1,
            params: { model: "z_image_turbo", prompt: "Carthage harbor at sunrise" },
          },
          {
            id: "n_if",
            type: "core.if",
            typeVersion: 1,
            params: {
              combinator: "and",
              conditions: [
                { leftValue: "{{ $trigger.hdUpscale }}", operator: "equals", rightValue: true },
                { leftValue: "{{ $json.url }}", operator: "exists" },
              ],
            },
          },
          {
            id: "n_upscale",
            type: "media.upscale",
            typeVersion: 1,
            params: {
              model: "magnific_precision_upscaler_v2",
              // Reads $json.url passed through core.if unchanged!
              media: "{{ $json.url }}",
              config: { scale_factor: 4 },
            },
          },
          {
            id: "n_save_hd",
            type: "workspace.save_media",
            typeVersion: 1,
            params: { url: "{{ $json.url }}", projectId: "{{ $trigger.projectId }}" },
          },
          {
            id: "n_save_direct",
            type: "workspace.save_media",
            typeVersion: 1,
            params: {
              // Also reads $json.url passed through core.if unchanged!
              url: "{{ $json.url }}",
              projectId: "{{ $trigger.projectId }}",
            },
          },
        ],
        connections: {
          n_img: { main: [[{ node: "n_if", type: "main", index: 0 }]] },
          n_if: {
            main: [
              [{ node: "n_upscale", type: "main", index: 0 }],
              [{ node: "n_save_direct", type: "main", index: 0 }],
            ],
          },
          n_upscale: { main: [[{ node: "n_save_hd", type: "main", index: 0 }]] },
        },
      };

      // Case A: hdUpscale = true -> executes n_upscale + n_save_hd; skips n_save_direct
      const hTrue = makeHarness();
      const resTrue = await hTrue.engine.runFlow({
        userId: "u-branch",
        allowSystemNodes: true,
        input: { hdUpscale: true, projectId: "proj-1" },
        flow,
      });

      assert.equal(resTrue.status, "completed");
      assert.deepEqual(hTrue.modelCalls, ["z_image_turbo", "magnific_precision_upscaler_v2"]);
      assert.equal(hTrue.workspace.calls.length, 1);
      assert.equal(hTrue.workspace.calls[0].url, "https://cdn.provider/upscaled-4x.png");
      assert.equal(resTrue.nodeSummaries.n_upscale.status, "completed");
      assert.equal(resTrue.nodeSummaries.n_save_hd.status, "completed");
      assert.equal(resTrue.nodeSummaries.n_save_direct.status, "skipped");
      assert.deepEqual(Object.keys(resTrue.finalOutput), ["n_save_hd"]);

      // Case B: hdUpscale omitted (missing field!) -> evaluates false without crashing, cascades skip to n_upscale AND n_save_hd, runs n_save_direct!
      const hFalse = makeHarness();
      const resFalse = await hFalse.engine.runFlow({
        userId: "u-branch",
        allowSystemNodes: true,
        input: { projectId: "proj-1" },
        flow,
      });

      assert.equal(resFalse.status, "completed");
      assert.deepEqual(hFalse.modelCalls, ["z_image_turbo"]);
      assert.equal(hFalse.workspace.calls.length, 1);
      assert.equal(hFalse.workspace.calls[0].url, "https://cdn.provider/raw-1k.png");
      assert.equal(resFalse.nodeSummaries.n_upscale.status, "skipped");
      assert.equal(resFalse.nodeSummaries.n_save_hd.status, "skipped");
      assert.equal(resFalse.nodeSummaries.n_save_direct.status, "completed");
      assert.deepEqual(Object.keys(resFalse.finalOutput), ["n_save_direct"]);
    });

    it("handles single-branch wiring cleanly when the active output port has no connected downstream node", async () => {
      const { engine } = createTestFlowEngine();
      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_if",
            type: "core.if",
            typeVersion: 1,
            params: {
              conditions: [{ leftValue: "{{ $trigger.runExtra }}", operator: "equals", rightValue: true }],
            },
          },
          { id: "n_extra", type: "core.text", typeVersion: 1, params: { text: "extra-ran" } },
        ],
        connections: {
          n_if: { main: [[{ node: "n_extra", type: "main", index: 0 }]] },
        },
      };

      const res = await engine.runFlow({ input: { runExtra: false }, flow });
      assert.equal(res.status, "completed");
      assert.equal(res.nodeSummaries.n_if.status, "completed");
      assert.equal(res.nodeSummaries.n_extra.status, "skipped");
      assert.deepEqual(res.finalOutput, {});
    });
  });

  describe("3. Operators, combinator (and/or), options (caseSensitive & typeValidation), and missing-field safety", () => {
    it("evaluates all operators accurately including in/notIn, exists/notExists, empty/notEmpty, contains, startsWith/endsWith, and numeric comparisons", async () => {
      const { engine } = createTestFlowEngine();

      const cases = [
        {
          name: "exists on present value",
          input: { startFrame: "https://cdn/a.png" },
          params: { conditions: [{ leftValue: "{{ $trigger.startFrame }}", operator: "exists" }] },
          expectBranch: "n_true",
        },
        {
          name: "notExists on missing optional field",
          input: {},
          params: { conditions: [{ leftValue: "{{ $trigger.startFrame }}", operator: "notExists" }] },
          expectBranch: "n_true",
        },
        {
          name: "empty on blank string / empty array",
          input: { tags: [], note: "   " },
          params: {
            combinator: "and",
            conditions: [
              { leftValue: "{{ $trigger.tags }}", operator: "empty" },
              { leftValue: "{{ $trigger.note }}", operator: "empty" },
            ],
          },
          expectBranch: "n_true",
        },
        {
          name: "notEmpty on non-empty array",
          input: { tags: ["cinematic"] },
          params: { conditions: [{ leftValue: "{{ $trigger.tags }}", operator: "notEmpty" }] },
          expectBranch: "n_true",
        },
        {
          name: "in matches value inside list (multi-value comparison)",
          input: { model: "kling_3_0_pro" },
          params: {
            conditions: [
              { leftValue: "{{ $trigger.model }}", operator: "in", rightValue: ["veo_3_1", "kling_3_0_pro", "seedance_2"] },
            ],
          },
          expectBranch: "n_true",
        },
        {
          name: "notIn rejects value inside list",
          input: { model: "veo_3_1" },
          params: {
            conditions: [
              { leftValue: "{{ $trigger.model }}", operator: "notIn", rightValue: ["veo_3_1", "kling_3_0_pro"] },
            ],
          },
          expectBranch: "n_false",
        },
        {
          name: "contains on string and array + startsWith/endsWith",
          input: { url: "https://cdn.app/clip.mp4", roles: ["pro", "beta"] },
          params: {
            combinator: "and",
            conditions: [
              { leftValue: "{{ $trigger.url }}", operator: "startsWith", rightValue: "https://" },
              { leftValue: "{{ $trigger.url }}", operator: "endsWith", rightValue: ".mp4" },
              { leftValue: "{{ $trigger.roles }}", operator: "contains", rightValue: "pro" },
              { leftValue: "{{ $trigger.roles }}", operator: "notContains", rightValue: "banned" },
            ],
          },
          expectBranch: "n_true",
        },
        {
          name: "numeric gt/gte/lt/lte with OR combinator",
          input: { duration: 10 },
          params: {
            combinator: "or",
            conditions: [
              { leftValue: "{{ $trigger.duration }}", operator: "lt", rightValue: 5 },
              { leftValue: "{{ $trigger.duration }}", operator: "gte", rightValue: 10 },
            ],
          },
          expectBranch: "n_true",
        },
        {
          name: "caseSensitive defaults to true (HD !== hd)",
          input: { tier: "HD" },
          params: { conditions: [{ leftValue: "{{ $trigger.tier }}", operator: "equals", rightValue: "hd" }] },
          expectBranch: "n_false",
        },
        {
          name: "caseSensitive: false matches HD == hd",
          input: { tier: "HD" },
          params: {
            conditions: [{ leftValue: "{{ $trigger.tier }}", operator: "equals", rightValue: "hd" }],
            options: { caseSensitive: false },
          },
          expectBranch: "n_true",
        },
        {
          name: "typeValidation defaults to strict ('5' !== 5)",
          input: { count: "5" },
          params: { conditions: [{ leftValue: "{{ $trigger.count }}", operator: "equals", rightValue: 5 }] },
          expectBranch: "n_false",
        },
        {
          name: "typeValidation: loose allows '5' == 5 and 'true' == true without '' == 0 bug",
          input: { count: "5", flag: "true", blank: "" },
          params: {
            combinator: "and",
            conditions: [
              { leftValue: "{{ $trigger.count }}", operator: "equals", rightValue: 5 },
              { leftValue: "{{ $trigger.flag }}", operator: "equals", rightValue: true },
              { leftValue: "{{ $trigger.blank }}", operator: "notEquals", rightValue: 0 },
            ],
            options: { typeValidation: "loose" },
          },
          expectBranch: "n_true",
        },
      ];

      for (const tc of cases) {
        const res = await engine.runFlow({ input: tc.input, flow: makeIfBranchFlow(tc.params) });
        assert.equal(res.status, "completed", `Case "${tc.name}" failed: ${JSON.stringify(res.errorSummary)}`);
        assert.deepEqual(
          Object.keys(res.finalOutput),
          [tc.expectBranch],
          `Case "${tc.name}" routed to wrong branch: ${JSON.stringify(res.finalOutput)}`
        );
      }
    });

    it("enforces strict schema validation and blocks prototype keys even with allowMissingExpressionValues", async () => {
      const { engine } = createTestFlowEngine();

      // Empty conditions rejected
      const emptyCond = await engine.runFlow({
        flow: makeIfBranchFlow({ conditions: [] }),
      });
      assert.equal(emptyCond.status, "failed");
      assert.equal(emptyCond.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // Unknown operator rejected
      const badOp = await engine.runFlow({
        flow: makeIfBranchFlow({ conditions: [{ leftValue: 1, operator: "regex", rightValue: ".*" }] }),
      });
      assert.equal(badOp.status, "failed");
      assert.equal(badOp.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // Prototype key in expression still rejected fail-closed at validateFlow!
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: makeIfBranchFlow({
              conditions: [{ leftValue: "{{ $trigger.__proto__ }}", operator: "exists" }],
            }),
          }),
        (err) => err instanceof FlowValidationError && err.code === "EXPRESSION_FORBIDDEN_KEY"
      );
    });
  });
});
