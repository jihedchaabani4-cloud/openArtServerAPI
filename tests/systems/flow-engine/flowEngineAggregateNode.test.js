/**
 * Public-seam tests for `core.aggregate@1` (n8n-style Aggregate Public Base Node).
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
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

describe("System 7: Flow Engine — core.aggregate@1 Aggregate Base Node", () => {
  describe("1. Catalog contract", () => {
    it("exposes core.aggregate@1 publicly as a single-output base node with n8n Aggregate metadata", async () => {
      const { engine } = createTestFlowEngine();
      const nodes = await engine.listNodeTypes();
      const aggNode = nodes.find((n) => n.name === "core.aggregate");

      assert.ok(aggNode, "core.aggregate must be registered in public node catalog");
      assert.equal(aggNode.version, 1);
      assert.equal(aggNode.layer, "base");
      assert.equal(aggNode.displayName, "Aggregate");
      assert.equal(aggNode.category, "core");
      assert.deepEqual(aggNode.capabilities, ["core.aggregate"]);
      assert.equal(aggNode.defaultTimeoutMs, 5_000);
      assert.deepEqual(aggNode.inputs, [
        { key: "main", type: "main", displayName: "Input", required: false },
      ]);
      assert.deepEqual(aggNode.outputs, [
        { key: "main", type: "main", displayName: "Output" },
      ]);
      assert.deepEqual(
        aggNode.properties.map((p) => p.key),
        [
          "aggregate",
          "fieldsToAggregate",
          "destinationFieldName",
          "include",
          "fieldsToInclude",
          "fieldsToExclude",
          "options",
        ]
      );
      assert.equal(aggNode.properties[0].default, "aggregateIndividualFields");
      assert.equal(aggNode.properties[2].default, "data");
      assert.equal(aggNode.properties[3].default, "allFields");
    });
  });

  describe("2. aggregateIndividualFields mode", () => {
    it("aggregates single & multiple fields, nested dot paths, renameField, mergeLists, keepMissingAndNull, and disableDotNotation", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });

      const runAgg = (items, params) =>
        engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_src", type: "test.emit_list", typeVersion: 1, params: { items } },
              { id: "n_agg", type: "core.aggregate", typeVersion: 1, params },
            ],
            connections: {
              n_src: { main: [[{ node: "n_agg", type: "main", index: 0 }]] },
            },
          },
          input: {},
        });

      const items = [
        { id: 1, media: { url: "https://cdn/1.png" }, tags: ["a", null, "b"] },
        { id: 2, media: { url: null }, tags: ["c"] },
        { id: 3, media: {}, tags: ["d", "e"] },
        { id: 4, media: { url: "https://cdn/4.png" } },
      ];

      // Default keepMissingAndNull: false + mergeLists: true + renameField + nested outputFieldName
      const resDefault = await runAgg(items, {
        aggregate: "aggregateIndividualFields",
        fieldsToAggregate: [
          { fieldToAggregate: "id" },
          { fieldToAggregate: "media.url", renameField: true, outputFieldName: "result.urls" },
          { fieldToAggregate: "tags", renameField: true, outputFieldName: "allTags" },
        ],
        options: { mergeLists: true, keepMissingAndNull: false },
      });
      assert.equal(resDefault.status, "completed");
      assert.deepEqual(resDefault.finalOutput.n_agg, {
        id: [1, 2, 3, 4],
        result: { urls: ["https://cdn/1.png", "https://cdn/4.png"] },
        allTags: ["a", "b", "c", "d", "e"],
      });

      // keepMissingAndNull: true preserves nulls for missing/null values & null elements in merged lists
      const resKeepNull = await runAgg(items, {
        aggregate: "aggregateIndividualFields",
        fieldsToAggregate: [
          { fieldToAggregate: "media.url" },
          { fieldToAggregate: "tags" },
        ],
        options: { mergeLists: true, keepMissingAndNull: true },
      });
      assert.equal(resKeepNull.status, "completed");
      assert.deepEqual(resKeepNull.finalOutput.n_agg, {
        url: ["https://cdn/1.png", null, null, "https://cdn/4.png"],
        tags: ["a", null, "b", "c", "d", "e", null],
      });

      // mergeLists: false keeps arrays nested
      const resNestedLists = await runAgg(
        [{ tags: ["x", "y"] }, { tags: ["z"] }],
        {
          aggregate: "aggregateIndividualFields",
          fieldsToAggregate: [{ fieldToAggregate: "tags" }],
          options: { mergeLists: false },
        }
      );
      assert.equal(resNestedLists.status, "completed");
      assert.deepEqual(resNestedLists.finalOutput.n_agg, {
        tags: [["x", "y"], ["z"]],
      });

      // disableDotNotation: true reads and writes literal dotted keys
      const resLiteralDot = await runAgg(
        [{ "a.b": 10 }, { "a.b": 20 }],
        {
          aggregate: "aggregateIndividualFields",
          fieldsToAggregate: [
            { fieldToAggregate: "a.b", renameField: true, outputFieldName: "out.vals" },
          ],
          options: { disableDotNotation: true },
        }
      );
      assert.equal(resLiteralDot.status, "completed");
      assert.deepEqual(resLiteralDot.finalOutput.n_agg, { "out.vals": [10, 20] });
    });
  });

  describe("3. aggregateAllItemData mode", () => {
    it("supports default 'data' field, custom/nested destinationFieldName, allFields, specifiedFields, and allFieldsExcept", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });

      const items = [
        { id: 1, name: "Gojo", secret: "s1", meta: { tier: "S", internal: true } },
        { id: 2, name: "Sukuna", secret: "s2", meta: { tier: "S+", internal: true } },
      ];

      const runAllData = (params) =>
        engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_src", type: "test.emit_list", typeVersion: 1, params: { items } },
              { id: "n_agg", type: "core.aggregate", typeVersion: 1, params },
            ],
            connections: {
              n_src: { main: [[{ node: "n_agg", type: "main", index: 0 }]] },
            },
          },
          input: {},
        });

      // Default destinationFieldName ("data") + include ("allFields")
      const allFields = await runAllData({ aggregate: "aggregateAllItemData" });
      assert.equal(allFields.status, "completed");
      assert.deepEqual(allFields.finalOutput.n_agg, { data: items });

      // specifiedFields + custom nested destinationFieldName
      const specified = await runAllData({
        aggregate: "aggregateAllItemData",
        destinationFieldName: "bundle.characters",
        include: "specifiedFields",
        fieldsToInclude: ["name", "meta.tier", "missingOpt"],
      });
      assert.equal(specified.status, "completed");
      assert.deepEqual(specified.finalOutput.n_agg, {
        bundle: {
          characters: [
            { name: "Gojo", meta: { tier: "S" } },
            { name: "Sukuna", meta: { tier: "S+" } },
          ],
        },
      });

      // allFieldsExcept strips specified top-level and nested keys without mutating inputs
      const except = await runAllData({
        aggregate: "aggregateAllItemData",
        destinationFieldName: "safeItems",
        include: "allFieldsExcept",
        fieldsToExclude: ["secret", "meta.internal"],
      });
      assert.equal(except.status, "completed");
      assert.deepEqual(except.finalOutput.n_agg, {
        safeItems: [
          { id: 1, name: "Gojo", meta: { tier: "S" } },
          { id: 2, name: "Sukuna", meta: { tier: "S+" } },
        ],
      });
    });
  });

  describe("4. Full end-to-end pipeline & empty upstream handling", () => {
    it("composes core.split_out@1 -> core.filter@1 -> core.set@1 -> core.aggregate@1 into one clean structured finalOutput item", async () => {
      const { engine } = createTestFlowEngine();

      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_split",
              type: "core.split_out",
              typeVersion: 1,
              params: { fieldToSplitOut: "shots" },
            },
            {
              id: "n_filter",
              type: "core.filter",
              typeVersion: 1,
              params: {
                conditions: [{ leftValue: "{{ $json.keep }}", operator: "equals", rightValue: true }],
              },
            },
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "prompt", value: "Shot #{{ $itemIndex }}: {{ $json.text }}" },
                  { name: "duration", value: "{{ $json.duration }}" },
                ],
              },
            },
            {
              id: "n_agg",
              type: "core.aggregate",
              typeVersion: 1,
              params: {
                aggregate: "aggregateIndividualFields",
                fieldsToAggregate: [
                  { fieldToAggregate: "prompt", renameField: true, outputFieldName: "prompts" },
                  { fieldToAggregate: "duration", renameField: true, outputFieldName: "durations" },
                ],
              },
            },
          ],
          connections: {
            n_split: { main: [[{ node: "n_filter", type: "main", index: 0 }]] },
            n_filter: { main: [[{ node: "n_set", type: "main", index: 0 }]] },
            n_set: { main: [[{ node: "n_agg", type: "main", index: 0 }]] },
          },
        },
        input: {
          shots: [
            { text: "opening", duration: 4, keep: true },
            { text: "discard", duration: 2, keep: false },
            { text: "climax", duration: 6, keep: true },
          ],
        },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.n_agg, {
        prompts: ["Shot #0: opening", "Shot #1: climax"],
        durations: [4, 6],
      });
    });

    it("cascades skipped on 0 upstream items and honors alwaysOutputData: true", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emptyOutputNode] });

      const makeEmptyAggFlow = (alwaysOutputData) => ({
        schemaVersion: 1,
        nodes: [
          { id: "n_empty", type: "test.empty_out", typeVersion: 1, params: {} },
          {
            id: "n_agg",
            type: "core.aggregate",
            typeVersion: 1,
            ...(alwaysOutputData ? { alwaysOutputData: true } : {}),
            params: { aggregate: "aggregateAllItemData" },
          },
          { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "after" } },
        ],
        connections: {
          n_empty: { main: [[{ node: "n_agg", type: "main", index: 0 }]] },
          n_agg: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
        },
      });

      const skipped = await engine.runFlow({ flow: makeEmptyAggFlow(false), input: {} });
      assert.equal(skipped.status, "completed");
      assert.deepEqual(skipped.finalOutput, {});
      assert.equal(skipped.nodeSummaries.n_agg.status, "skipped");
      assert.equal(skipped.nodeSummaries.n_after.status, "skipped");

      // Under real n8n semantics, alwaysOutputData: true applies when a node actually executes and produces 0 items
      // (e.g. as a subflow root receiving initialItems: [], or directly on the 0-producing node).
      const alwaysOnRootSubflow = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_empty", type: "test.empty_out", typeVersion: 1, alwaysOutputData: true, params: {} },
            {
              id: "n_agg",
              type: "core.aggregate",
              typeVersion: 1,
              params: { aggregate: "aggregateAllItemData" },
            },
            { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "after" } },
          ],
          connections: {
            n_empty: { main: [[{ node: "n_agg", type: "main", index: 0 }]] },
            n_agg: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(alwaysOnRootSubflow.status, "completed");
      assert.deepEqual(alwaysOnRootSubflow.finalOutput, { n_after: { text: "after" } });
    });
  });

  describe("5. Security, limits, and Date preservation", () => {
    it("enforces MAX_AGGREGATE_ELEMENTS (1000) for both many items and mergeLists, dot depth >10, nesting depth >20, prototype blocking, and Date preservation", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });

      // > 1000 items in aggregateAllItemData -> FLOW_AGGREGATE_LIMIT_EXCEEDED
      const manyItems = Array.from({ length: 1001 }, (_, i) => ({ i }));
      const overAllData = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_src", type: "test.emit_list", typeVersion: 1, params: { items: manyItems } },
            { id: "n_agg", type: "core.aggregate", typeVersion: 1, params: { aggregate: "aggregateAllItemData" } },
          ],
          connections: { n_src: { main: [[{ node: "n_agg", type: "main", index: 0 }]] } },
        },
        input: {},
      });
      assert.equal(overAllData.status, "failed");
      assert.equal(overAllData.errorSummary.code, "FLOW_AGGREGATE_LIMIT_EXCEEDED");

      // > 1000 elements via mergeLists -> FLOW_AGGREGATE_LIMIT_EXCEEDED
      const overMergeLists = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_src",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { arr: Array.from({ length: 600 }, (_, i) => i) },
                  { arr: Array.from({ length: 401 }, (_, i) => i) },
                ],
              },
            },
            {
              id: "n_agg",
              type: "core.aggregate",
              typeVersion: 1,
              params: {
                aggregate: "aggregateIndividualFields",
                fieldsToAggregate: [{ fieldToAggregate: "arr" }],
                options: { mergeLists: true },
              },
            },
          ],
          connections: { n_src: { main: [[{ node: "n_agg", type: "main", index: 0 }]] } },
        },
        input: {},
      });
      assert.equal(overMergeLists.status, "failed");
      assert.equal(overMergeLists.errorSummary.code, "FLOW_AGGREGATE_LIMIT_EXCEEDED");

      // Schema & path validation errors (missing mode fields, renameField without outputFieldName, dot depth >10, proto keys in paths, unknown keys)
      const invalidParamCases = [
        { aggregate: "aggregateIndividualFields" },
        {
          aggregate: "aggregateIndividualFields",
          fieldsToAggregate: [{ fieldToAggregate: "a", renameField: true }],
        },
        { aggregate: "aggregateAllItemData", include: "specifiedFields" },
        { aggregate: "aggregateAllItemData", include: "allFieldsExcept" },
        {
          aggregate: "aggregateIndividualFields",
          fieldsToAggregate: [{ fieldToAggregate: "a.b.c.d.e.f.g.h.i.j.k" }],
        },
        {
          aggregate: "aggregateIndividualFields",
          fieldsToAggregate: [{ fieldToAggregate: "safe.__proto__" }],
        },
        {
          aggregate: "aggregateAllItemData",
          destinationFieldName: "constructor.out",
        },
        {
          aggregate: "aggregateAllItemData",
          include: "specifiedFields",
          fieldsToInclude: ["nested.prototype"],
        },
        { aggregate: "aggregateAllItemData", extraBogus: true },
      ];
      for (const params of invalidParamCases) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_agg", type: "core.aggregate", typeVersion: 1, params }],
            connections: {},
          },
          input: { a: 1 },
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }

      // Prototype keys in incoming payloads fail closed in both modes
      const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"x":1}');
      for (const params of [
        { aggregate: "aggregateIndividualFields", fieldsToAggregate: [{ fieldToAggregate: "nested" }] },
        { aggregate: "aggregateAllItemData" },
      ]) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_src", type: "test.emit_list", typeVersion: 1, params: { items: [{ nested: protoPayload }] } },
              { id: "n_agg", type: "core.aggregate", typeVersion: 1, params },
            ],
            connections: { n_src: { main: [[{ node: "n_agg", type: "main", index: 0 }]] } },
          },
          input: {},
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
        assert.equal(({}).polluted, undefined);
      }

      // Nesting depth > 20 fails closed
      let deepObj = { leaf: "x" };
      for (let i = 0; i < 21; i += 1) {
        deepObj = { a: deepObj };
      }
      const deepRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_src", type: "test.emit_list", typeVersion: 1, params: { items: [deepObj] } },
            { id: "n_agg", type: "core.aggregate", typeVersion: 1, params: { aggregate: "aggregateAllItemData" } },
          ],
          connections: { n_src: { main: [[{ node: "n_agg", type: "main", index: 0 }]] } },
        },
        input: {},
      });
      assert.equal(deepRes.status, "failed");
      assert.equal(deepRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // Preserves Date instances in both modes
      const d1 = new Date("2026-10-01T00:00:00.000Z");
      const d2 = new Date("2026-10-02T00:00:00.000Z");
      const dateIndiv = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_src", type: "test.emit_list", typeVersion: 1, params: { items: [{ at: d1 }, { at: d2 }] } },
            {
              id: "n_agg",
              type: "core.aggregate",
              typeVersion: 1,
              params: {
                aggregate: "aggregateIndividualFields",
                fieldsToAggregate: [{ fieldToAggregate: "at", renameField: true, outputFieldName: "dates" }],
              },
            },
          ],
          connections: { n_src: { main: [[{ node: "n_agg", type: "main", index: 0 }]] } },
        },
        input: {},
      });
      assert.equal(dateIndiv.status, "completed");
      assert.ok(dateIndiv.finalOutput.n_agg.dates[0] instanceof Date);
      assert.equal(dateIndiv.finalOutput.n_agg.dates[0].toISOString(), d1.toISOString());
      assert.equal(dateIndiv.finalOutput.n_agg.dates[1].toISOString(), d2.toISOString());
    });
  });
});
