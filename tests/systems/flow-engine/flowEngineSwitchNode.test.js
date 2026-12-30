/**
 * Public-seam tests for `core.switch@1` (n8n v3-style Multi-Output Switch Public Base Node).
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FlowValidationError } from "#flow-engine/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

describe("System 7: Flow Engine — core.switch@1 Multi-Output Routing Base Node", () => {
  describe("1. Catalog contract", () => {
    it("exposes core.switch@1 publicly as a dynamic-output base node with rules and options params", async () => {
      const { engine } = createTestFlowEngine();
      const nodes = await engine.listNodeTypes();
      const switchNode = nodes.find((n) => n.name === "core.switch");

      assert.ok(switchNode, "core.switch must be registered in public node catalog");
      assert.equal(switchNode.version, 1);
      assert.equal(switchNode.visibility, "public");
      assert.equal(switchNode.layer, "base");
      assert.equal(switchNode.category, "core");
      assert.equal(switchNode.dynamicOutputs, true);
      assert.deepEqual(
        switchNode.properties.map((p) => p.key),
        ["rules", "options"]
      );
    });
  });

  describe("2. Multi-way routing, pass-through $json, cascading skip, and fallbackOutput", () => {
    function buildPlanRouterFlow(options = { fallbackOutput: "extra" }) {
      return {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_seed",
            type: "core.text",
            typeVersion: 1,
            params: { text: "ticket:{{ $trigger.ticketId }}" },
          },
          {
            id: "n_switch",
            type: "core.switch",
            typeVersion: 1,
            params: {
              rules: [
                {
                  outputKey: "vip",
                  conditions: [{ leftValue: "{{ $trigger.plan }}", operator: "equals", rightValue: "vip" }],
                },
                {
                  outputKey: "pro",
                  conditions: [{ leftValue: "{{ $trigger.plan }}", operator: "equals", rightValue: "pro" }],
                },
                {
                  outputKey: "free",
                  conditions: [{ leftValue: "{{ $trigger.plan }}", operator: "equals", rightValue: "free" }],
                },
              ],
              options,
            },
          },
          // Multi-step VIP branch to prove cascading skip when inactive
          {
            id: "n_vip_step1",
            type: "core.text",
            typeVersion: 1,
            params: { text: "vip-1:{{ $json.text }}" },
          },
          {
            id: "n_vip_step2",
            type: "core.text",
            typeVersion: 1,
            params: { text: "vip-2:{{ $json.text }}" },
          },
          {
            id: "n_pro",
            type: "core.text",
            typeVersion: 1,
            params: { text: "pro:{{ $json.text }}" },
          },
          {
            id: "n_free",
            type: "core.text",
            typeVersion: 1,
            params: { text: "free:{{ $json.text }}" },
          },
          {
            id: "n_fallback",
            type: "core.text",
            typeVersion: 1,
            params: { text: "default:{{ $json.text }}" },
          },
        ],
        connections: {
          n_seed: { main: [[{ node: "n_switch", type: "main", index: 0 }]] },
          n_switch: {
            main: [
              [{ node: "n_vip_step1", type: "main", index: 0 }],
              [{ node: "n_pro", type: "main", index: 0 }],
              [{ node: "n_free", type: "main", index: 0 }],
              [{ node: "n_fallback", type: "main", index: 0 }],
            ],
          },
          n_vip_step1: { main: [[{ node: "n_vip_step2", type: "main", index: 0 }]] },
        },
      };
    }

    it("routes to matching rule port, passes $json unchanged, and cascade-skips all inactive branches", async () => {
      const { engine } = createTestFlowEngine();
      const flow = buildPlanRouterFlow({ fallbackOutput: "extra" });

      const vipRun = await engine.runFlow({
        flow,
        input: { plan: "vip", ticketId: "T-1" },
      });
      assert.equal(vipRun.status, "completed");
      assert.deepEqual(vipRun.finalOutput, { n_vip_step2: { text: "vip-2:vip-1:ticket:T-1" } });
      assert.equal(vipRun.nodeSummaries.n_vip_step1.status, "completed");
      assert.equal(vipRun.nodeSummaries.n_vip_step2.status, "completed");
      assert.equal(vipRun.nodeSummaries.n_pro.status, "skipped");
      assert.equal(vipRun.nodeSummaries.n_free.status, "skipped");
      assert.equal(vipRun.nodeSummaries.n_fallback.status, "skipped");

      const proRun = await engine.runFlow({
        flow,
        input: { plan: "pro", ticketId: "T-2" },
      });
      assert.equal(proRun.status, "completed");
      assert.deepEqual(proRun.finalOutput, { n_pro: { text: "pro:ticket:T-2" } });
      assert.equal(proRun.nodeSummaries.n_vip_step1.status, "skipped");
      assert.equal(proRun.nodeSummaries.n_vip_step2.status, "skipped");
      assert.equal(proRun.nodeSummaries.n_free.status, "skipped");
      assert.equal(proRun.nodeSummaries.n_fallback.status, "skipped");
    });

    it("routes unmatched items to extra fallback port when fallbackOutput is 'extra', and drops cleanly when 'none'", async () => {
      const { engine } = createTestFlowEngine();

      // fallbackOutput: "extra" -> port 3 (n_fallback) runs
      const extraRun = await engine.runFlow({
        flow: buildPlanRouterFlow({ fallbackOutput: "extra" }),
        input: { plan: "unknown_tier", ticketId: "T-3" },
      });
      assert.equal(extraRun.status, "completed");
      assert.deepEqual(extraRun.finalOutput, { n_fallback: { text: "default:ticket:T-3" } });
      assert.equal(extraRun.nodeSummaries.n_vip_step1.status, "skipped");
      assert.equal(extraRun.nodeSummaries.n_vip_step2.status, "skipped");
      assert.equal(extraRun.nodeSummaries.n_pro.status, "skipped");
      assert.equal(extraRun.nodeSummaries.n_free.status, "skipped");
      assert.equal(extraRun.nodeSummaries.n_fallback.status, "completed");

      // fallbackOutput: "none" (default) -> all branches skipped cleanly
      const noneRun = await engine.runFlow({
        flow: buildPlanRouterFlow({ fallbackOutput: "none" }),
        input: { plan: "unknown_tier", ticketId: "T-4" },
      });
      assert.equal(noneRun.status, "completed");
      assert.deepEqual(noneRun.finalOutput, {});
      assert.equal(noneRun.nodeSummaries.n_vip_step1.status, "skipped");
      assert.equal(noneRun.nodeSummaries.n_pro.status, "skipped");
      assert.equal(noneRun.nodeSummaries.n_free.status, "skipped");
      assert.equal(noneRun.nodeSummaries.n_fallback.status, "skipped");
    });
  });

  describe("3. First-match vs allMatchingOutputs, rule combinators, options, and missing fields", () => {
    function buildOverlapFlow(options = {}) {
      return {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_switch",
            type: "core.switch",
            typeVersion: 1,
            params: {
              rules: [
                {
                  outputKey: "high_score",
                  conditions: [{ leftValue: "{{ $trigger.score }}", operator: "gte", rightValue: 80 }],
                },
                {
                  outputKey: "urgent_or_vip",
                  combinator: "or",
                  conditions: [
                    { leftValue: "{{ $trigger.tags }}", operator: "contains", rightValue: "urgent" },
                    { leftValue: "{{ $trigger.tier }}", operator: "equals", rightValue: "VIP" },
                  ],
                },
                {
                  outputKey: "missing_owner",
                  conditions: [{ leftValue: "{{ $trigger.owner }}", operator: "notExists" }],
                },
              ],
              options,
            },
          },
          { id: "n_out0", type: "core.text", typeVersion: 1, params: { text: "high_score" } },
          { id: "n_out1", type: "core.text", typeVersion: 1, params: { text: "urgent_or_vip" } },
          { id: "n_out2", type: "core.text", typeVersion: 1, params: { text: "missing_owner" } },
          { id: "n_fallback", type: "core.text", typeVersion: 1, params: { text: "fallback" } },
        ],
        connections: {
          n_switch: {
            main: [
              [{ node: "n_out0", type: "main", index: 0 }],
              [{ node: "n_out1", type: "main", index: 0 }],
              [{ node: "n_out2", type: "main", index: 0 }],
              [{ node: "n_fallback", type: "main", index: 0 }],
            ],
          },
        },
      };
    }

    it("stops at first matching rule by default (allMatchingOutputs: false) and broadcasts to all matching ports when true", async () => {
      const { engine } = createTestFlowEngine();
      // Input satisfies Rule 0 (score 95 >= 80), Rule 1 (tier "vip" with caseSensitive: false), AND Rule 2 (owner missing)
      const overlapInput = { score: "95", tier: "vip", tags: ["normal"] };

      // Default: first match only (port 0)
      const firstMatch = await engine.runFlow({
        flow: buildOverlapFlow({
          allMatchingOutputs: false,
          fallbackOutput: "extra",
          caseSensitive: false,
          typeValidation: "loose",
        }),
        input: overlapInput,
      });
      assert.equal(firstMatch.status, "completed");
      assert.deepEqual(firstMatch.finalOutput, { n_out0: { text: "high_score" } });
      assert.equal(firstMatch.nodeSummaries.n_out0.status, "completed");
      assert.equal(firstMatch.nodeSummaries.n_out1.status, "skipped");
      assert.equal(firstMatch.nodeSummaries.n_out2.status, "skipped");
      assert.equal(firstMatch.nodeSummaries.n_fallback.status, "skipped");

      // Broadcast: allMatchingOutputs: true -> ports 0, 1, and 2 ALL run; fallback stays skipped
      const allMatch = await engine.runFlow({
        flow: buildOverlapFlow({
          allMatchingOutputs: true,
          fallbackOutput: "extra",
          caseSensitive: false,
          typeValidation: "loose",
        }),
        input: overlapInput,
      });
      assert.equal(allMatch.status, "completed");
      assert.deepEqual(allMatch.finalOutput, {
        n_out0: { text: "high_score" },
        n_out1: { text: "urgent_or_vip" },
        n_out2: { text: "missing_owner" },
      });
      assert.equal(allMatch.nodeSummaries.n_fallback.status, "skipped");

      // Broadcast + fallbackOutput: "extra" when NO rule matches -> fallback runs alone
      const noneMatch = await engine.runFlow({
        flow: buildOverlapFlow({
          allMatchingOutputs: true,
          fallbackOutput: "extra",
        }),
        input: { score: 10, tier: "basic", tags: [], owner: "ops" },
      });
      assert.equal(noneMatch.status, "completed");
      assert.deepEqual(noneMatch.finalOutput, { n_fallback: { text: "fallback" } });
      assert.equal(noneMatch.nodeSummaries.n_out0.status, "skipped");
      assert.equal(noneMatch.nodeSummaries.n_out1.status, "skipped");
      assert.equal(noneMatch.nodeSummaries.n_out2.status, "skipped");
    });

    it("enforces strict schema validation and rejects prototype keys even with allowMissingExpressionValues", async () => {
      const { engine } = createTestFlowEngine();

      // Empty rules array rejected
      const emptyRules = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_sw", type: "core.switch", typeVersion: 1, params: { rules: [] } }],
          connections: {},
        },
        input: {},
      });
      assert.equal(emptyRules.status, "failed");
      assert.equal(emptyRules.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // Unknown option key rejected by .strict()
      const unknownOpt = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_sw",
              type: "core.switch",
              typeVersion: 1,
              params: {
                rules: [{ conditions: [{ leftValue: 1, operator: "equals", rightValue: 1 }] }],
                options: { fallbackOutput: "none", extraBogus: true },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(unknownOpt.status, "failed");
      assert.equal(unknownOpt.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // Prototype key injection still blocked at validation time
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                {
                  id: "n_sw",
                  type: "core.switch",
                  typeVersion: 1,
                  params: {
                    rules: [
                      {
                        conditions: [
                          { leftValue: "{{ $trigger.__proto__.polluted }}", operator: "exists" },
                        ],
                      },
                    ],
                  },
                },
              ],
              connections: {},
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "EXPRESSION_FORBIDDEN_KEY"
      );
    });
  });

  describe("4. Multi-item per-item routing and allMatchingOutputs branch isolation", () => {
    it("splits multi-item lists per item across matching rule ports and extra fallback port", async () => {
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
      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_src",
            type: "test.emit_list",
            typeVersion: 1,
            params: {
              items: [
                { id: 1, plan: "vip" },
                { id: 2, plan: "pro" },
                { id: 3, plan: "unknown" },
                { id: 4, plan: "vip" },
              ],
            },
          },
          {
            id: "n_switch",
            type: "core.switch",
            typeVersion: 1,
            params: {
              options: { fallbackOutput: "extra" },
              rules: [
                { conditions: [{ leftValue: "{{ $json.plan }}", operator: "equals", rightValue: "vip" }] },
                { conditions: [{ leftValue: "{{ $json.plan }}", operator: "equals", rightValue: "pro" }] },
                { conditions: [{ leftValue: "{{ $json.plan }}", operator: "equals", rightValue: "enterprise" }] },
              ],
            },
          },
          { id: "n_vip", type: "test.collect_all", typeVersion: 1, params: {} },
          { id: "n_pro", type: "test.collect_all", typeVersion: 1, params: {} },
          { id: "n_ent", type: "test.collect_all", typeVersion: 1, params: {} },
          { id: "n_fb", type: "test.collect_all", typeVersion: 1, params: {} },
        ],
        connections: {
          n_src: { main: [[{ node: "n_switch", type: "main", index: 0 }]] },
          n_switch: {
            main: [
              [{ node: "n_vip", type: "main", index: 0 }],
              [{ node: "n_pro", type: "main", index: 0 }],
              [{ node: "n_ent", type: "main", index: 0 }],
              [{ node: "n_fb", type: "main", index: 0 }],
            ],
          },
        },
      };

      const res = await engine.runFlow({ flow, input: {} });
      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.n_vip.items, [
        { id: 1, plan: "vip" },
        { id: 4, plan: "vip" },
      ]);
      assert.deepEqual(res.finalOutput.n_pro.items, [{ id: 2, plan: "pro" }]);
      assert.equal(res.nodeSummaries.n_ent.status, "skipped");
      assert.deepEqual(res.finalOutput.n_fb.items, [{ id: 3, plan: "unknown" }]);
    });

    it("clones items per matching branch when allMatchingOutputs is true so parallel branches never share mutable refs", async () => {
      const mutateNode = {
        description: { name: "test.mutate", version: 1, visibility: "public", displayName: "Mutate" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        async execute(ctx) {
          const item = ctx.getInputItem(0);
          item.json.meta.flag = "mutated_by_branch_0";
          return { kind: "output", outputs: [[{ json: { flag: item.json.meta.flag } }]] };
        },
      };
      const inspectNode = {
        description: { name: "test.inspect_meta", version: 1, visibility: "public", displayName: "Inspect Meta" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        async execute(ctx) {
          const item = ctx.getInputItem(0);
          return { kind: "output", outputs: [[{ json: { flag: item.json.meta.flag } }]] };
        },
      };

      const { engine } = createTestFlowEngine({ extraNodes: [mutateNode, inspectNode] });
      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_seed",
              type: "core.set",
              typeVersion: 1,
              params: { mode: "raw", jsonOutput: { score: 95, meta: { flag: "clean" } } },
            },
            {
              id: "n_sw",
              type: "core.switch",
              typeVersion: 1,
              params: {
                options: { allMatchingOutputs: true },
                rules: [
                  { conditions: [{ leftValue: "{{ $json.score }}", operator: "gte", rightValue: 50 }] },
                  { conditions: [{ leftValue: "{{ $json.score }}", operator: "gte", rightValue: 90 }] },
                ],
              },
            },
            { id: "n_b0", type: "test.mutate", typeVersion: 1, params: {} },
            { id: "n_b1", type: "test.inspect_meta", typeVersion: 1, params: {} },
          ],
          connections: {
            n_seed: { main: [[{ node: "n_sw", type: "main", index: 0 }]] },
            n_sw: {
              main: [
                [{ node: "n_b0", type: "main", index: 0 }],
                [{ node: "n_b1", type: "main", index: 0 }],
              ],
            },
          },
        },
        input: {},
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.n_b0, { flag: "mutated_by_branch_0" });
      assert.deepEqual(res.finalOutput.n_b1, { flag: "clean" });
    });
  });
});
