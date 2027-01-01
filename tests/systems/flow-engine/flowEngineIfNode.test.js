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
    it("routes models.run -> core.if -> (true: upscale -> save_hd | false: save_direct), passing $json unchanged and skipping inactive branch completely", async () => {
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
            type: "models.run",
            typeVersion: 1,
            params: { model: "z_image_turbo", config: { prompt: "Carthage harbor at sunrise" } },
          },
          {
            id: "n_if",
            type: "core.if",
            typeVersion: 1,
            params: {
              combinator: "and",
              conditions: [
                { leftValue: "{{ $trigger.hdUpscale }}", operator: "equals", rightValue: true },
                { leftValue: "{{ $json.result }}", operator: "exists" },
              ],
            },
          },
          {
            id: "n_upscale",
            type: "models.run",
            typeVersion: 1,
            params: {
              model: "magnific_precision_upscaler_v2",
              // Reads $json.result passed through core.if unchanged!
              config: { input_image: "{{ $json.result }}", scale_factor: 4 },
            },
          },
          {
            id: "n_save_hd",
            type: "workspace.save_media",
            typeVersion: 1,
            params: { url: "{{ $json.result }}", projectId: "{{ $trigger.projectId }}" },
          },
          {
            id: "n_save_direct",
            type: "workspace.save_media",
            typeVersion: 1,
            params: {
              // Also reads $json.result passed through core.if unchanged!
              url: "{{ $json.result }}",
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

  describe("4. Multi-item per-item splitting and conditionUtils edge-case regressions", () => {
    it("splits multi-item lists item-by-item into true and false ports instead of routing the whole batch by item 0", async () => {
      const emitListNode = {
        description: { name: "test.emit_list", version: 1, visibility: "public", displayName: "Emit List" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        async execute(ctx) {
          return { kind: "output", outputs: [(ctx.params.items || []).map((json) => ({ json }))] };
        },
      };
      const collectAllNode = {
        description: { name: "test.collect_all", version: 1, visibility: "public", displayName: "Collect All" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        async execute(ctx) {
          return { kind: "output", outputs: [[{ json: { items: ctx.getInputItems().map((it) => it.json) } }]] };
        },
      };

      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, collectAllNode] });
      const makeSplitFlow = (items) => ({
        schemaVersion: 1,
        nodes: [
          { id: "n_src", type: "test.emit_list", typeVersion: 1, params: { items } },
          {
            id: "n_if",
            type: "core.if",
            typeVersion: 1,
            params: {
              conditions: [{ leftValue: "{{ $json.tier }}", operator: "equals", rightValue: "vip" }],
            },
          },
          { id: "n_true_out", type: "test.collect_all", typeVersion: 1, params: {} },
          { id: "n_false_out", type: "test.collect_all", typeVersion: 1, params: {} },
        ],
        connections: {
          n_src: { main: [[{ node: "n_if", type: "main", index: 0 }]] },
          n_if: {
            main: [
              [{ node: "n_true_out", type: "main", index: 0 }],
              [{ node: "n_false_out", type: "main", index: 0 }],
            ],
          },
        },
      });

      const mixed = await engine.runFlow({
        flow: makeSplitFlow([
          { id: 1, tier: "vip" },
          { id: 2, tier: "free" },
          { id: 3, tier: "vip" },
        ]),
        input: {},
      });
      assert.equal(mixed.status, "completed");
      assert.deepEqual(mixed.finalOutput.n_true_out.items, [
        { id: 1, tier: "vip" },
        { id: 3, tier: "vip" },
      ]);
      assert.deepEqual(mixed.finalOutput.n_false_out.items, [{ id: 2, tier: "free" }]);

      // When every item matches true, false port remains skipped cleanly
      const allTrue = await engine.runFlow({
        flow: makeSplitFlow([
          { id: 1, tier: "vip" },
          { id: 2, tier: "vip" },
        ]),
        input: {},
      });
      assert.equal(allTrue.status, "completed");
      assert.deepEqual(allTrue.finalOutput.n_true_out.items, [
        { id: 1, tier: "vip" },
        { id: 2, tier: "vip" },
      ]);
      assert.equal(allTrue.nodeSummaries.n_false_out.status, "skipped");
    });

    it("fixes loose non-finite numbers, numeric string transitivity, '0'/'1' booleans, Date/Map/Set/RegExp empty checks, and notContains on undefined/null", async () => {
      const { engine } = createTestFlowEngine();

      const cases = [
        {
          name: "loose NaN == NaN is false",
          input: { a: Number.NaN, b: Number.NaN },
          params: {
            conditions: [{ leftValue: "{{ $trigger.a }}", operator: "equals", rightValue: "{{ $trigger.b }}" }],
            options: { typeValidation: "loose" },
          },
          expectBranch: "n_false",
        },
        {
          name: "loose NaN == 'NaN' is false",
          input: { a: Number.NaN },
          params: {
            conditions: [{ leftValue: "{{ $trigger.a }}", operator: "equals", rightValue: "NaN" }],
            options: { typeValidation: "loose" },
          },
          expectBranch: "n_false",
        },
        {
          name: "loose Infinity == 'Infinity' is false",
          input: { a: Number.POSITIVE_INFINITY },
          params: {
            conditions: [{ leftValue: "{{ $trigger.a }}", operator: "equals", rightValue: "Infinity" }],
            options: { typeValidation: "loose" },
          },
          expectBranch: "n_false",
        },
        {
          name: "loose -Infinity == '-Infinity' is false",
          input: { a: Number.NEGATIVE_INFINITY },
          params: {
            conditions: [{ leftValue: "{{ $trigger.a }}", operator: "equals", rightValue: "-Infinity" }],
            options: { typeValidation: "loose" },
          },
          expectBranch: "n_false",
        },
        {
          name: "loose numeric strings '5' == '05' is true (transitivity)",
          input: { a: "5", b: "05" },
          params: {
            conditions: [{ leftValue: "{{ $trigger.a }}", operator: "equals", rightValue: "{{ $trigger.b }}" }],
            options: { typeValidation: "loose" },
          },
          expectBranch: "n_true",
        },
        {
          name: "loose boolean coercion accepts '1' and '0' strings",
          input: { yesStr: "1", noStr: "0", blank: "" },
          params: {
            combinator: "and",
            conditions: [
              { leftValue: "{{ $trigger.yesStr }}", operator: "equals", rightValue: true },
              { leftValue: "{{ $trigger.noStr }}", operator: "equals", rightValue: false },
              { leftValue: "{{ $trigger.blank }}", operator: "notEquals", rightValue: false },
            ],
            options: { typeValidation: "loose" },
          },
          expectBranch: "n_true",
        },
        {
          name: "isEmptyValue: valid Date, non-empty Map/Set, and RegExp are NOT empty; invalid Date and empty Map/Set/plain object ARE empty",
          input: {
            validDate: new Date("2026-06-01T00:00:00.000Z"),
            invalidDate: new Date("invalid"),
            emptyMap: new Map(),
            fullMap: new Map([["k", 1]]),
            emptySet: new Set(),
            fullSet: new Set([1]),
            regex: /abc/,
            emptyObj: {},
          },
          params: {
            combinator: "and",
            conditions: [
              { leftValue: "{{ $trigger.validDate }}", operator: "notEmpty" },
              { leftValue: "{{ $trigger.invalidDate }}", operator: "empty" },
              { leftValue: "{{ $trigger.emptyMap }}", operator: "empty" },
              { leftValue: "{{ $trigger.fullMap }}", operator: "notEmpty" },
              { leftValue: "{{ $trigger.emptySet }}", operator: "empty" },
              { leftValue: "{{ $trigger.fullSet }}", operator: "notEmpty" },
              { leftValue: "{{ $trigger.regex }}", operator: "notEmpty" },
              { leftValue: "{{ $trigger.emptyObj }}", operator: "empty" },
            ],
          },
          expectBranch: "n_true",
        },
        {
          name: "notContains returns true when leftValue is missing (undefined) or null",
          input: { nullVal: null },
          params: {
            combinator: "and",
            conditions: [
              { leftValue: "{{ $trigger.missingField }}", operator: "notContains", rightValue: "banned" },
              { leftValue: "{{ $trigger.nullVal }}", operator: "notContains", rightValue: "banned" },
            ],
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
  });
});
