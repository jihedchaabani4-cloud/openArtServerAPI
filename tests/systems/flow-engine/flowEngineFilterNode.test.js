/**
 * Public-seam tests for `core.filter@1` (n8n v2.3-style Filter Public Base Node).
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FlowValidationError } from "#flow-engine/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

const emitListNode = {
  description: {
    name: "test.emit_list",
    version: 1,
    visibility: "public",
    displayName: "Emit List",
  },
  paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
  async execute(ctx) {
    return {
      kind: "output",
      outputs: [(ctx.params.items || []).map((json) => ({ json }))],
    };
  },
};

const emptyOutputNode = {
  description: {
    name: "test.empty_out",
    version: 1,
    visibility: "public",
    displayName: "Empty Output",
  },
  paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
  async execute() {
    return { kind: "output", outputs: [[]] };
  },
};

describe("System 7: Flow Engine — core.filter@1 Filter Base Node", () => {
  describe("1. Catalog contract", () => {
    it("exposes core.filter@1 publicly as a single-output base node with n8n Filter v2.3 metadata", async () => {
      const { engine } = createTestFlowEngine();
      const nodes = await engine.listNodeTypes();
      const filterNode = nodes.find((n) => n.name === "core.filter");

      assert.ok(filterNode, "core.filter must be registered in public node catalog");
      assert.equal(filterNode.version, 1);
      assert.equal(filterNode.visibility, "public");
      assert.equal(filterNode.layer, "base");
      assert.equal(filterNode.displayName, "Filter");
      assert.equal(filterNode.category, "core");
      assert.deepEqual(filterNode.capabilities, ["core.filter"]);
      assert.equal(filterNode.defaultTimeoutMs, 5_000);
      assert.deepEqual(filterNode.inputs, [
        { key: "main", type: "main", displayName: "Input", required: false },
      ]);
      assert.deepEqual(filterNode.outputs, [
        { key: "main", type: "main", displayName: "Kept" },
      ]);
      assert.deepEqual(
        filterNode.properties.map((p) => p.key),
        ["conditions", "combinator", "options"]
      );
    });
  });

  describe("2. Multi-item list filtering and downstream composition", () => {
    it("keeps only matching items in order, passes $json unchanged to downstream core.set, and preserves multi-item terminal finalOutput", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });
      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_src",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { id: 1, status: "active", score: 90 },
                  { id: 2, status: "archived", score: 95 },
                  { id: 3, status: "active", score: 40 },
                  { id: 4, status: "active", score: 85 },
                ],
              },
            },
            {
              id: "n_filter",
              type: "core.filter",
              typeVersion: 1,
              params: {
                combinator: "and",
                conditions: [
                  { leftValue: "{{ $json.status }}", operator: "equals", rightValue: "active" },
                  { leftValue: "{{ $json.score }}", operator: "gte", rightValue: 80 },
                ],
              },
            },
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                includeOtherFields: true,
                assignments: [{ name: "badge", value: "top-{{ $json.id }}" }],
              },
            },
          ],
          connections: {
            n_src: { main: [[{ node: "n_filter", type: "main", index: 0 }]] },
            n_filter: { main: [[{ node: "n_set", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.n_set, [
        { id: 1, status: "active", score: 90, badge: "top-1" },
        { id: 4, status: "active", score: 85, badge: "top-4" },
      ]);
    });

    it("cascades skipped to downstream nodes when all items are dropped, and honors alwaysOutputData: true override", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });

      const makeAllDroppedFlow = (alwaysOutputData = false) => ({
        schemaVersion: 1,
        nodes: [
          {
            id: "n_src",
            type: "test.emit_list",
            typeVersion: 1,
            params: {
              items: [
                { id: 1, score: 10 },
                { id: 2, score: 20 },
              ],
            },
          },
          {
            id: "n_filter",
            type: "core.filter",
            typeVersion: 1,
            ...(alwaysOutputData ? { alwaysOutputData: true } : {}),
            params: {
              conditions: [{ leftValue: "{{ $json.score }}", operator: "gte", rightValue: 90 }],
            },
          },
          {
            id: "n_step1",
            type: "core.text",
            typeVersion: 1,
            params: { text: "step1" },
          },
          {
            id: "n_step2",
            type: "core.text",
            typeVersion: 1,
            params: { text: "step2:{{ $json.text }}" },
          },
        ],
        connections: {
          n_src: { main: [[{ node: "n_filter", type: "main", index: 0 }]] },
          n_filter: { main: [[{ node: "n_step1", type: "main", index: 0 }]] },
          n_step1: { main: [[{ node: "n_step2", type: "main", index: 0 }]] },
        },
      });

      // Default: all dropped -> cascade skip to n_step1 and n_step2, completed with {}
      const droppedRes = await engine.runFlow({ flow: makeAllDroppedFlow(false), input: {} });
      assert.equal(droppedRes.status, "completed");
      assert.deepEqual(droppedRes.finalOutput, {});
      assert.equal(droppedRes.nodeSummaries.n_filter.status, "completed");
      assert.equal(droppedRes.nodeSummaries.n_step1.status, "skipped");
      assert.equal(droppedRes.nodeSummaries.n_step2.status, "skipped");

      // alwaysOutputData: true -> emits [{ json: {} }] so downstream executes
      const alwaysRes = await engine.runFlow({ flow: makeAllDroppedFlow(true), input: {} });
      assert.equal(alwaysRes.status, "completed");
      assert.deepEqual(alwaysRes.finalOutput, { n_step2: { text: "step2:step1" } });
      assert.equal(alwaysRes.nodeSummaries.n_step1.status, "completed");
      assert.equal(alwaysRes.nodeSummaries.n_step2.status, "completed");
    });
  });

  describe("3. Single-item, combinator/options, missing fields, paired $itemIndex/$node, executeOnce, and zero-item upstream", () => {
    it("filters single items with and/or combinators, caseSensitive/loose options, and missing optional fields", async () => {
      const { engine } = createTestFlowEngine();

      const makeSingleFlow = (filterParams) => ({
        schemaVersion: 1,
        nodes: [
          { id: "n_filter", type: "core.filter", typeVersion: 1, params: filterParams },
          { id: "n_kept", type: "core.text", typeVersion: 1, params: { text: "kept" } },
        ],
        connections: {
          n_filter: { main: [[{ node: "n_kept", type: "main", index: 0 }]] },
        },
      });

      // Kept via OR + caseSensitive: false + typeValidation: loose + missing optional field
      const kept = await engine.runFlow({
        flow: makeSingleFlow({
          combinator: "or",
          options: { caseSensitive: false, typeValidation: "loose" },
          conditions: [
            { leftValue: "{{ $trigger.tier }}", operator: "equals", rightValue: "PRO" },
            { leftValue: "{{ $trigger.count }}", operator: "equals", rightValue: 5 },
          ],
        }),
        input: { tier: "free", count: "5" },
      });
      assert.equal(kept.status, "completed");
      assert.deepEqual(kept.finalOutput, { n_kept: { text: "kept" } });

      // Missing optional fields handled cleanly without EXPRESSION_VALUE_MISSING
      const missingFieldCheck = await engine.runFlow({
        flow: makeSingleFlow({
          combinator: "and",
          conditions: [
            { leftValue: "{{ $trigger.deletedAt }}", operator: "notExists" },
            { leftValue: "{{ $trigger.note }}", operator: "empty" },
            { leftValue: "{{ $trigger.name }}", operator: "exists" },
          ],
        }),
        input: { name: "asset-1", note: "   " },
      });
      assert.equal(missingFieldCheck.status, "completed");
      assert.deepEqual(missingFieldCheck.finalOutput, { n_kept: { text: "kept" } });

      // Dropped single item skips downstream
      const dropped = await engine.runFlow({
        flow: makeSingleFlow({
          conditions: [{ leftValue: "{{ $trigger.tier }}", operator: "equals", rightValue: "vip" }],
        }),
        input: { tier: "free" },
      });
      assert.equal(dropped.status, "completed");
      assert.deepEqual(dropped.finalOutput, {});
      assert.equal(dropped.nodeSummaries.n_kept.status, "skipped");
    });

    it("supports paired $itemIndex / $node['id'].json filtering and executeOnce: true", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });

      // Filter using $itemIndex and paired $node["n_meta"].json
      const pairedRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_meta",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [{ allow: true }, { allow: false }, { allow: true }],
              },
            },
            {
              id: "n_items",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [{ label: "zero" }, { label: "one" }, { label: "two" }],
              },
            },
            {
              id: "n_filter",
              type: "core.filter",
              typeVersion: 1,
              params: {
                combinator: "and",
                conditions: [
                  { leftValue: '{{ $node["n_meta"].json.allow }}', operator: "equals", rightValue: true },
                  { leftValue: "{{ $itemIndex }}", operator: "gte", rightValue: 1 },
                ],
              },
            },
          ],
          connections: {
            n_meta: { main: [[{ node: "n_items", type: "main", index: 0 }]] },
            n_items: { main: [[{ node: "n_filter", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(pairedRes.status, "completed");
      // Only item index 2 has allow:true AND $itemIndex >= 1 -> single kept item object
      assert.deepEqual(pairedRes.finalOutput.n_filter, { label: "two" });

      // executeOnce: true evaluates only item 0 and outputs at most 1 item
      const onceRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_src",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { id: 1, ok: true },
                  { id: 2, ok: true },
                  { id: 3, ok: true },
                ],
              },
            },
            {
              id: "n_filter",
              type: "core.filter",
              typeVersion: 1,
              executeOnce: true,
              params: {
                conditions: [{ leftValue: "{{ $json.ok }}", operator: "equals", rightValue: true }],
              },
            },
          ],
          connections: {
            n_src: { main: [[{ node: "n_filter", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(onceRes.status, "completed");
      assert.deepEqual(onceRes.finalOutput.n_filter, { id: 1, ok: true });
    });

    it("emits empty output (zero phantom {}) when direct upstream emits 0 items", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emptyOutputNode] });
      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_empty", type: "test.empty_out", typeVersion: 1, params: {} },
            {
              id: "n_filter",
              type: "core.filter",
              typeVersion: 1,
              params: { conditions: [{ leftValue: 1, operator: "equals", rightValue: 1 }] },
            },
            { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "must-not-run" } },
          ],
          connections: {
            n_empty: { main: [[{ node: "n_filter", type: "main", index: 0 }]] },
            n_filter: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput, {});
      assert.equal(res.nodeSummaries.n_after.status, "skipped");
    });
  });

  describe("4. Strict schema validation & security", () => {
    it("rejects empty conditions, >50 conditions, unknown keys/operators, and prototype-key expressions", async () => {
      const { engine } = createTestFlowEngine();

      const invalidParamsList = [
        { label: "empty conditions", params: { conditions: [] } },
        {
          label: "unknown param key",
          params: {
            conditions: [{ leftValue: 1, operator: "equals", rightValue: 1 }],
            bogusKey: true,
          },
        },
        {
          label: "unknown operator",
          params: {
            conditions: [{ leftValue: "abc", operator: "regex", rightValue: ".*" }],
          },
        },
        {
          label: ">50 conditions",
          params: {
            conditions: Array.from({ length: 51 }, () => ({
              leftValue: 1,
              operator: "equals",
              rightValue: 1,
            })),
          },
        },
      ];

      for (const tc of invalidParamsList) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_filter", type: "core.filter", typeVersion: 1, params: tc.params }],
            connections: {},
          },
          input: {},
        });
        assert.equal(res.status, "failed", `${tc.label}: expected failed`);
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID", `${tc.label}: expected FLOW_NODE_PARAMS_INVALID`);
      }

      // Prototype key injection rejected statically even with allowMissingExpressionValues: true
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                {
                  id: "n_filter",
                  type: "core.filter",
                  typeVersion: 1,
                  params: {
                    conditions: [{ leftValue: "{{ $trigger.__proto__ }}", operator: "exists" }],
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
});
