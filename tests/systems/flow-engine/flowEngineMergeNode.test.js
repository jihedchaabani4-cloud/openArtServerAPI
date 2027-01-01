/**
 * Public-seam tests for `core.merge@1` (n8n v3.3-style Multi-Input Merge Public Base Node)
 * and generic multi-input fan-in support in `flowValidator` / `FlowExecutor`.
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FlowValidationError } from "#flow-engine/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

describe("System 7: Flow Engine — core.merge@1 Multi-Input Merge Base Node", () => {
  describe("1. Catalog contract", () => {
    it("exposes core.merge@1 publicly as a dynamic-input base node with n8n Merge v3.3 properties", async () => {
      const { engine } = createTestFlowEngine();
      const nodes = await engine.listNodeTypes();
      const mergeNode = nodes.find((n) => n.name === "core.merge");

      assert.ok(mergeNode, "core.merge must be registered in public node catalog");
      assert.equal(mergeNode.version, 1);
      assert.equal(mergeNode.layer, "base");
      assert.equal(mergeNode.category, "core");
      assert.equal(mergeNode.dynamicInputs, true);
      assert.deepEqual(
        mergeNode.properties.map((p) => p.key),
        ["mode", "combineBy", "mergeByFields", "joinMode", "useDataOfInput", "numberInputs", "options"]
      );
    });
  });

  describe("2. Append mode — re-converging switch/if branches into a single shared pipeline", () => {
    function buildSwitchSetMergeFlow() {
      return {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_switch",
            type: "core.switch",
            typeVersion: 1,
            params: {
              rules: [
                { conditions: [{ leftValue: "{{ $trigger.style }}", operator: "equals", rightValue: "jujutsu" }] },
                { conditions: [{ leftValue: "{{ $trigger.style }}", operator: "equals", rightValue: "cyberpunk" }] },
                { conditions: [{ leftValue: "{{ $trigger.style }}", operator: "equals", rightValue: "noir" }] },
              ],
              options: { fallbackOutput: "none" },
            },
          },
          {
            id: "n_set_jujutsu",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [
                { name: "prompt", value: "Domain expansion VFX, {{ $trigger.subject }}" },
                { name: "ratio", value: "9:16" },
              ],
            },
          },
          {
            id: "n_set_cyber",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [
                { name: "prompt", value: "Neon cyberpunk rain, {{ $trigger.subject }}" },
                { name: "ratio", value: "16:9" },
              ],
            },
          },
          {
            id: "n_set_noir",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [
                { name: "prompt", value: "Monochrome film noir, {{ $trigger.subject }}" },
                { name: "ratio", value: "4:3" },
              ],
            },
          },
          {
            id: "n_merge",
            type: "core.merge",
            typeVersion: 1,
            params: { mode: "append", numberInputs: 3 },
          },
          {
            id: "n_shared_render",
            type: "core.text",
            typeVersion: 1,
            params: { text: "[{{ $json.ratio }}] {{ $json.prompt }}" },
          },
        ],
        connections: {
          n_switch: {
            main: [
              [{ node: "n_set_jujutsu", type: "main", index: 0 }],
              [{ node: "n_set_cyber", type: "main", index: 0 }],
              [{ node: "n_set_noir", type: "main", index: 0 }],
            ],
          },
          n_set_jujutsu: { main: [[{ node: "n_merge", type: "main", index: 0 }]] },
          n_set_cyber: { main: [[{ node: "n_merge", type: "main", index: 1 }]] },
          n_set_noir: { main: [[{ node: "n_merge", type: "main", index: 2 }]] },
          n_merge: { main: [[{ node: "n_shared_render", type: "main", index: 0 }]] },
        },
      };
    }

    it("converges 3 switch -> set preset branches into one shared downstream node without duplication", async () => {
      const { engine } = createTestFlowEngine();
      const flow = buildSwitchSetMergeFlow();

      const r1 = await engine.runFlow({ flow, input: { style: "jujutsu", subject: "Shibuya" } });
      assert.equal(r1.status, "completed");
      assert.deepEqual(r1.finalOutput, { n_shared_render: { text: "[9:16] Domain expansion VFX, Shibuya" } });
      assert.equal(r1.nodeSummaries.n_set_jujutsu.status, "completed");
      assert.equal(r1.nodeSummaries.n_set_cyber.status, "skipped");
      assert.equal(r1.nodeSummaries.n_set_noir.status, "skipped");
      assert.equal(r1.nodeSummaries.n_merge.status, "completed");
      assert.equal(r1.nodeSummaries.n_shared_render.status, "completed");

      const r2 = await engine.runFlow({ flow, input: { style: "cyberpunk", subject: "Carthage" } });
      assert.equal(r2.status, "completed");
      assert.deepEqual(r2.finalOutput, { n_shared_render: { text: "[16:9] Neon cyberpunk rain, Carthage" } });
      assert.equal(r2.nodeSummaries.n_set_jujutsu.status, "skipped");
      assert.equal(r2.nodeSummaries.n_set_cyber.status, "completed");
      assert.equal(r2.nodeSummaries.n_set_noir.status, "skipped");
    });

    it("skips core.merge and downstream nodes when ALL incoming branches are skipped", async () => {
      const { engine } = createTestFlowEngine();
      const res = await engine.runFlow({
        flow: buildSwitchSetMergeFlow(),
        input: { style: "unknown_style", subject: "Nowhere" },
      });
      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput, {});
      assert.equal(res.nodeSummaries.n_set_jujutsu.status, "skipped");
      assert.equal(res.nodeSummaries.n_set_cyber.status, "skipped");
      assert.equal(res.nodeSummaries.n_set_noir.status, "skipped");
      assert.equal(res.nodeSummaries.n_merge.status, "skipped");
      assert.equal(res.nodeSummaries.n_shared_render.status, "skipped");
    });
  });

  describe("3. Combine mode (combineByPosition, combineByFields, combineAll) and Choose Branch", () => {
    it("merges parallel branch fields horizontally via combineByPosition with clashHandling", async () => {
      const { engine } = createTestFlowEngine();
      const makeCombineFlow = (clashHandling) => ({
        schemaVersion: 1,
        nodes: [
          {
            id: "n_img_meta",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "raw",
              jsonOutput: { imageUrl: "https://cdn.example/a.png", source: "image" },
            },
          },
          {
            id: "n_llm_meta",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "raw",
              jsonOutput: { caption: "Epic sunset", source: "llm" },
            },
          },
          {
            id: "n_merge",
            type: "core.merge",
            typeVersion: 1,
            params: {
              mode: "combine",
              combineBy: "combineByPosition",
              options: { clashHandling },
            },
          },
        ],
        connections: {
          n_img_meta: { main: [[{ node: "n_merge", type: "main", index: 0 }]] },
          n_llm_meta: { main: [[{ node: "n_merge", type: "main", index: 1 }]] },
        },
      });

      const preferLast = await engine.runFlow({ flow: makeCombineFlow("preferLast"), input: {} });
      assert.equal(preferLast.status, "completed");
      assert.deepEqual(preferLast.finalOutput.n_merge, {
        imageUrl: "https://cdn.example/a.png",
        caption: "Epic sunset",
        source: "llm",
      });

      const preferFirst = await engine.runFlow({ flow: makeCombineFlow("preferFirst"), input: {} });
      assert.equal(preferFirst.status, "completed");
      assert.deepEqual(preferFirst.finalOutput.n_merge, {
        imageUrl: "https://cdn.example/a.png",
        caption: "Epic sunset",
        source: "image",
      });
    });

    it("supports combineByFields (inner, left, right, full outer join + fuzzyCompare) and combineAll over multi-item lists", async () => {
      const emitListNode = {
        description: {
          name: "test.emit_list",
          version: 1,
          displayName: "Emit List",
        },
        paramsSchema: {
          safeParse: (v) => ({ success: true, data: v }),
        },
        async execute(ctx) {
          return {
            kind: "output",
            outputs: [(ctx.params.items || []).map((json) => ({ json }))],
          };
        },
      };

      const collectAllNode = {
        executionMode: "batch",
        description: {
          name: "test.collect_all",
          version: 1,
          displayName: "Collect All",
        },
        paramsSchema: {
          safeParse: (v) => ({ success: true, data: v }),
        },
        async execute(ctx) {
          return {
            kind: "output",
            outputs: [[{ json: { items: ctx.getInputItems().map((it) => it.json) } }]],
          };
        },
      };

      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, collectAllNode] });

      const runJoin = (mergeParams) =>
        engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_left",
                type: "test.emit_list",
                typeVersion: 1,
                params: {
                  items: [
                    { id: 1, name: "Gojo" },
                    { id: 2, name: "Sukuna" },
                  ],
                },
              },
              {
                id: "n_right",
                type: "test.emit_list",
                typeVersion: 1,
                params: {
                  items: [
                    { userId: "1", power: "Infinity" },
                    { userId: "3", power: "Ten Shadows" },
                  ],
                },
              },
              {
                id: "n_merge",
                type: "core.merge",
                typeVersion: 1,
                params: mergeParams,
              },
              {
                id: "n_collect",
                type: "test.collect_all",
                typeVersion: 1,
                params: {},
              },
            ],
            connections: {
              n_left: { main: [[{ node: "n_merge", type: "main", index: 0 }]] },
              n_right: { main: [[{ node: "n_merge", type: "main", index: 1 }]] },
              n_merge: { main: [[{ node: "n_collect", type: "main", index: 0 }]] },
            },
          },
          input: {},
        });

      // Inner join with fuzzyCompare (1 matches "1")
      const inner = await runJoin({
        mode: "combine",
        combineBy: "combineByFields",
        joinMode: "keepMatches",
        mergeByFields: [{ field1: "id", field2: "userId" }],
        options: { fuzzyCompare: true },
      });
      assert.equal(inner.status, "completed");
      assert.deepEqual(inner.finalOutput.n_collect.items, [{ id: 1, name: "Gojo", userId: "1", power: "Infinity" }]);

      // Left join (enrichInput1)
      const left = await runJoin({
        mode: "combine",
        combineBy: "combineByFields",
        joinMode: "enrichInput1",
        mergeByFields: [{ field1: "id", field2: "userId" }],
        options: { fuzzyCompare: true },
      });
      assert.deepEqual(left.finalOutput.n_collect.items, [
        { id: 1, name: "Gojo", userId: "1", power: "Infinity" },
        { id: 2, name: "Sukuna" },
      ]);

      // Right join (enrichInput2)
      const right = await runJoin({
        mode: "combine",
        combineBy: "combineByFields",
        joinMode: "enrichInput2",
        mergeByFields: [{ field1: "id", field2: "userId" }],
        options: { fuzzyCompare: true },
      });
      assert.deepEqual(right.finalOutput.n_collect.items, [
        { id: 1, name: "Gojo", userId: "1", power: "Infinity" },
        { userId: "3", power: "Ten Shadows" },
      ]);

      // Full outer join (keepEverything)
      const full = await runJoin({
        mode: "combine",
        combineBy: "combineByFields",
        joinMode: "keepEverything",
        mergeByFields: [{ field1: "id", field2: "userId" }],
        options: { fuzzyCompare: true },
      });
      assert.deepEqual(full.finalOutput.n_collect.items, [
        { id: 1, name: "Gojo", userId: "1", power: "Infinity" },
        { id: 2, name: "Sukuna" },
        { userId: "3", power: "Ten Shadows" },
      ]);

      // combineAll (Cartesian 2 x 2 = 4)
      const all = await runJoin({ mode: "combine", combineBy: "combineAll" });
      assert.equal(all.status, "completed");
      assert.equal(all.finalOutput.n_collect.items.length, 4);
    });

    it("supports chooseBranch mode and cleanly skips downstream when chosen input port is empty", async () => {
      const { engine } = createTestFlowEngine();
      const makeChooseFlow = (useDataOfInput, numberInputs = 2) => ({
        schemaVersion: 1,
        nodes: [
          { id: "n_a", type: "core.text", typeVersion: 1, params: { text: "from-0" } },
          { id: "n_b", type: "core.text", typeVersion: 1, params: { text: "from-1" } },
          {
            id: "n_merge",
            type: "core.merge",
            typeVersion: 1,
            params: { mode: "chooseBranch", useDataOfInput, numberInputs },
          },
          { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "got:{{ $json.text }}" } },
        ],
        connections: {
          n_a: { main: [[{ node: "n_merge", type: "main", index: 0 }]] },
          n_b: { main: [[{ node: "n_merge", type: "main", index: 1 }]] },
          n_merge: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
        },
      });

      const pick1 = await engine.runFlow({ flow: makeChooseFlow(1, 2), input: {} });
      assert.equal(pick1.status, "completed");
      assert.deepEqual(pick1.finalOutput, { n_after: { text: "got:from-1" } });

      // Port 2 is within numberInputs=3 but unwired -> returns empty branch, cleanly skipping n_after
      const pickEmpty = await engine.runFlow({ flow: makeChooseFlow(2, 3), input: {} });
      assert.equal(pickEmpty.status, "completed");
      assert.deepEqual(pickEmpty.finalOutput, {});
      assert.equal(pickEmpty.nodeSummaries.n_after.status, "skipped");

      // useDataOfInput >= numberInputs fails schema validation
      const outOfRange = await engine.runFlow({ flow: makeChooseFlow(2, 2), input: {} });
      assert.equal(outOfRange.status, "failed");
      assert.equal(outOfRange.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    });
  });

  describe("4. Security, validation, and n8n fan-in / cycle invariants", () => {
    it("supports n8n-native fan-in on single-input nodes, rejects inputPort > 0 on single-input nodes, detects cycles through core.merge, and blocks prototype paths", async () => {
      const { engine } = createTestFlowEngine();

      // Single-input node (core.text) now supports n8n-native fan-in on input port 0 (runs once per active incoming branch)
      const fanInRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
            { id: "b", type: "core.text", typeVersion: 1, params: { text: "2" } },
            { id: "c", type: "core.text", typeVersion: 1, params: { text: "from:{{ $json.text }}" } },
          ],
          connections: {
            a: { main: [[{ node: "c", type: "main", index: 0 }]] },
            b: { main: [[{ node: "c", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(fanInRes.status, "completed");
      assert.deepEqual(fanInRes.finalOutput.c, [{ text: "from:1" }, { text: "from:2" }]);

      // Single-input node MUST still reject invalid inputPort > 0
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
                { id: "c", type: "core.text", typeVersion: 1, params: { text: "3" } },
              ],
              connections: {
                a: { main: [[{ node: "c", type: "main", index: 1 }]] },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_INPUT_PORT"
      );

      // Cycle involving core.merge MUST still be rejected with CYCLE_DETECTED
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
                { id: "m", type: "core.merge", typeVersion: 1, params: { mode: "append" } },
              ],
              connections: {
                a: { main: [[{ node: "m", type: "main", index: 0 }]] },
                m: { main: [[{ node: "a", type: "main", index: 0 }]] },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "CYCLE_DETECTED"
      );

      // combineByFields without mergeByFields rejected
      const missingFields = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "m",
              type: "core.merge",
              typeVersion: 1,
              params: { mode: "combine", combineBy: "combineByFields" },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(missingFields.status, "failed");
      assert.equal(missingFields.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // Forbidden prototype key in mergeByFields rejected fail-closed
      const protoField = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "m",
              type: "core.merge",
              typeVersion: 1,
              params: {
                mode: "combine",
                combineBy: "combineByFields",
                mergeByFields: [{ field1: "a.__proto__", field2: "id" }],
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(protoField.status, "failed");
      assert.equal(protoField.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    });
  });

  describe("5. Regression tests — keyless joins, keepNonMatches, 3-input combineAll, sparse ports, output caps, and deep security", () => {
    const emitListNode = {
      description: { name: "test.emit_list", version: 1, displayName: "Emit List" },
      paramsSchema: { safeParse: (v) => ({ success: true, data: v }) },
      async execute(ctx) {
        return { kind: "output", outputs: [(ctx.params.items || []).map((json) => ({ json }))] };
      },
    };
    const collectAllNode = {
      executionMode: "batch",
      description: { name: "test.collect_all", version: 1, displayName: "Collect All" },
      paramsSchema: { safeParse: (v) => ({ success: true, data: v }) },
      async execute(ctx) {
        return { kind: "output", outputs: [[{ json: { items: ctx.getInputItems().map((it) => it.json) } }]] };
      },
    };

    it("never matches undefined/missing join keys in combineByFields (strict or fuzzy) and supports keepNonMatches anti-join", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, collectAllNode] });

      const runTwoInputMerge = (leftItems, rightItems, mergeParams) =>
        engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_l", type: "test.emit_list", typeVersion: 1, params: { items: leftItems } },
              { id: "n_r", type: "test.emit_list", typeVersion: 1, params: { items: rightItems } },
              { id: "n_m", type: "core.merge", typeVersion: 1, params: mergeParams },
              { id: "n_c", type: "test.collect_all", typeVersion: 1, params: {} },
            ],
            connections: {
              n_l: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
              n_r: { main: [[{ node: "n_m", type: "main", index: 1 }]] },
              n_m: { main: [[{ node: "n_c", type: "main", index: 0 }]] },
            },
          },
          input: {},
        });

      // Keyless items must NOT Cartesian-match each other (strict or fuzzy) nor match null
      for (const fuzzyCompare of [false, true]) {
        const res = await runTwoInputMerge(
          [{ name: "A" }, { name: "B" }],
          [{ label: "X" }, { id: null, label: "Y" }],
          {
            mode: "combine",
            combineBy: "combineByFields",
            joinMode: "keepMatches",
            mergeByFields: [{ field1: "id", field2: "id" }],
            options: { fuzzyCompare },
          }
        );
        assert.equal(res.status, "completed");
        assert.equal(res.nodeSummaries.n_c.status, "skipped");
      }

      // keepNonMatches (anti-join): emits only unmatched items from input 1 and input 2
      const antiJoin = await runTwoInputMerge(
        [
          { id: 1, name: "Gojo" },
          { id: 2, name: "Sukuna" },
        ],
        [
          { userId: "1", power: "Infinity" },
          { userId: "3", power: "Ten Shadows" },
        ],
        {
          mode: "combine",
          combineBy: "combineByFields",
          joinMode: "keepNonMatches",
          mergeByFields: [{ field1: "id", field2: "userId" }],
          options: { fuzzyCompare: true },
        }
      );
      assert.equal(antiJoin.status, "completed");
      assert.deepEqual(antiJoin.finalOutput.n_c.items, [
        { id: 2, name: "Sukuna" },
        { userId: "3", power: "Ten Shadows" },
      ]);

      // disableDotNotation matches literal dotted keys
      const literalDot = await runTwoInputMerge(
        [{ "user.id": "u1", role: "admin" }],
        [{ "user.id": "u1", region: "EU" }],
        {
          mode: "combine",
          combineBy: "combineByFields",
          joinMode: "keepMatches",
          mergeByFields: [{ field1: "user.id", field2: "user.id" }],
          options: { disableDotNotation: true },
        }
      );
      assert.equal(literalDot.status, "completed");
      assert.deepEqual(literalDot.finalOutput.n_c.items, [{ "user.id": "u1", role: "admin", region: "EU" }]);

      // MAX_DOT_DEPTH (10) enforced on mergeByFields dot paths
      const tooDeepPath = await runTwoInputMerge([{ id: 1 }], [{ id: 1 }], {
        mode: "combine",
        combineBy: "combineByFields",
        mergeByFields: [{ field1: "a.b.c.d.e.f.g.h.i.j.k", field2: "id" }],
      });
      assert.equal(tooDeepPath.status, "failed");
      assert.equal(tooDeepPath.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    });

    it("supports 3-input combineAll, includeUnpaired: true, sparse unwired ports without breaking skipped branches, and enforces MAX_MERGE_OUTPUT_ITEMS", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, collectAllNode] });

      // 3-input combineAll (2 x 2 x 2 = 8 combinations)
      const threeWayAll = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: [{ a: 1 }, { a: 2 }] } },
            { id: "n1", type: "test.emit_list", typeVersion: 1, params: { items: [{ b: "x" }, { b: "y" }] } },
            { id: "n2", type: "test.emit_list", typeVersion: 1, params: { items: [{ c: true }, { c: false }] } },
            {
              id: "n_m",
              type: "core.merge",
              typeVersion: 1,
              params: { mode: "combine", combineBy: "combineAll", numberInputs: 3 },
            },
            { id: "n_c", type: "test.collect_all", typeVersion: 1, params: {} },
          ],
          connections: {
            n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
            n1: { main: [[{ node: "n_m", type: "main", index: 1 }]] },
            n2: { main: [[{ node: "n_m", type: "main", index: 2 }]] },
            n_m: { main: [[{ node: "n_c", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(threeWayAll.status, "completed");
      assert.equal(threeWayAll.finalOutput.n_c.items.length, 8);
      assert.deepEqual(threeWayAll.finalOutput.n_c.items[0], { a: 1, b: "x", c: true });
      assert.deepEqual(threeWayAll.finalOutput.n_c.items[7], { a: 2, b: "y", c: false });

      // combineByPosition with includeUnpaired: true keeps tail items from longer port
      const unpaired = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: [{ a: 1 }, { a: 2 }] } },
            { id: "n1", type: "test.emit_list", typeVersion: 1, params: { items: [{ b: 10 }] } },
            {
              id: "n_m",
              type: "core.merge",
              typeVersion: 1,
              params: { mode: "combine", combineBy: "combineByPosition", options: { includeUnpaired: true } },
            },
            { id: "n_c", type: "test.collect_all", typeVersion: 1, params: {} },
          ],
          connections: {
            n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
            n1: { main: [[{ node: "n_m", type: "main", index: 1 }]] },
            n_m: { main: [[{ node: "n_c", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(unpaired.status, "completed");
      assert.deepEqual(unpaired.finalOutput.n_c.items, [{ a: 1, b: 10 }, { a: 2 }]);

      // Sparse unwired middle port (ports 0 and 2 wired; port 1 unwired) still pairs cleanly
      const sparsePorts = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: [{ a: 1 }] } },
            { id: "n2", type: "test.emit_list", typeVersion: 1, params: { items: [{ c: 3 }] } },
            {
              id: "n_m",
              type: "core.merge",
              typeVersion: 1,
              params: { mode: "combine", combineBy: "combineByPosition", numberInputs: 3 },
            },
            { id: "n_c", type: "test.collect_all", typeVersion: 1, params: {} },
          ],
          connections: {
            n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
            n2: { main: [[{ node: "n_m", type: "main", index: 2 }]] },
            n_m: { main: [[{ node: "n_c", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(sparsePorts.status, "completed");
      assert.deepEqual(sparsePorts.finalOutput.n_c.items, [{ a: 1, c: 3 }]);

      // Legitimate wired-but-skipped branch on port 1 still yields 0 paired items when includeUnpaired: false
      const skippedBranch = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: [{ a: 1 }] } },
            {
              id: "n_if",
              type: "core.if",
              typeVersion: 1,
              params: { conditions: [{ leftValue: false, operator: "equals", rightValue: true }] },
            },
            { id: "n_skipped", type: "core.text", typeVersion: 1, params: { text: "never" } },
            {
              id: "n_m",
              type: "core.merge",
              typeVersion: 1,
              params: { mode: "combine", combineBy: "combineByPosition", options: { includeUnpaired: false } },
            },
            { id: "n_c", type: "test.collect_all", typeVersion: 1, params: {} },
          ],
          connections: {
            n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
            n_if: { main: [[{ node: "n_skipped", type: "main", index: 0 }], []] },
            n_skipped: { main: [[{ node: "n_m", type: "main", index: 1 }]] },
            n_m: { main: [[{ node: "n_c", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(skippedBranch.status, "completed");
      assert.equal(skippedBranch.nodeSummaries.n_c.status, "skipped");

      // chooseBranch enforces MAX_MERGE_OUTPUT_ITEMS (1000)
      const hugeItems = Array.from({ length: 1005 }, (_, i) => ({ idx: i }));
      const chooseCap = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: hugeItems } },
            { id: "n_m", type: "core.merge", typeVersion: 1, params: { mode: "chooseBranch", useDataOfInput: 0 } },
          ],
          connections: {
            n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(chooseCap.status, "failed");
      assert.equal(chooseCap.errorSummary.code, "FLOW_MERGE_LIMIT_EXCEEDED");

      // combineAll enforces MAX_MERGE_OUTPUT_ITEMS (40 x 40 = 1600 > 1000)
      const forty = Array.from({ length: 40 }, (_, i) => ({ i }));
      const combineCap = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: forty } },
            { id: "n1", type: "test.emit_list", typeVersion: 1, params: { items: forty } },
            { id: "n_m", type: "core.merge", typeVersion: 1, params: { mode: "combine", combineBy: "combineAll" } },
          ],
          connections: {
            n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
            n1: { main: [[{ node: "n_m", type: "main", index: 1 }]] },
          },
        },
        input: {},
      });
      assert.equal(combineCap.status, "failed");
      assert.equal(combineCap.errorSummary.code, "FLOW_MERGE_LIMIT_EXCEEDED");

      // 3-input combineAll with [50, 50, 0] (port 2 skipped branch) has product 0 -> must NOT falsely throw FLOW_MERGE_LIMIT_EXCEEDED
      const fifty = Array.from({ length: 50 }, (_, i) => ({ i }));
      const zeroProductAll = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: fifty } },
            { id: "n1", type: "test.emit_list", typeVersion: 1, params: { items: fifty } },
            {
              id: "n_if",
              type: "core.if",
              typeVersion: 1,
              params: { conditions: [{ leftValue: false, operator: "equals", rightValue: true }] },
            },
            { id: "n_skipped", type: "core.text", typeVersion: 1, params: { text: "never" } },
            {
              id: "n_m",
              type: "core.merge",
              typeVersion: 1,
              params: { mode: "combine", combineBy: "combineAll", numberInputs: 3 },
            },
            { id: "n_c", type: "test.collect_all", typeVersion: 1, params: {} },
          ],
          connections: {
            n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
            n1: { main: [[{ node: "n_m", type: "main", index: 1 }]] },
            n_if: { main: [[{ node: "n_skipped", type: "main", index: 0 }], []] },
            n_skipped: { main: [[{ node: "n_m", type: "main", index: 2 }]] },
            n_m: { main: [[{ node: "n_c", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(zeroProductAll.status, "completed");
      assert.equal(zeroProductAll.nodeSummaries.n_c.status, "skipped");
    });

    it("rejects nested __proto__/constructor/prototype keys and excessive nesting depth (> 20) across merge modes", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });

      const nestedProto = { nested: JSON.parse('{"__proto__":{"polluted":true}}') };
      const nestedCtor = { arr: [{ constructor: { prototype: { polluted: true } } }] };

      for (const mergeParams of [
        { mode: "append" },
        { mode: "chooseBranch", useDataOfInput: 0 },
        { mode: "combine", combineBy: "combineByPosition" },
        { mode: "combine", combineBy: "combineAll" },
        {
          mode: "combine",
          combineBy: "combineByFields",
          mergeByFields: [{ field1: "id", field2: "id" }],
        },
      ]) {
        for (const payload of [nestedProto, nestedCtor]) {
          const res = await engine.runFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: [{ id: 1, ...payload }] } },
                { id: "n1", type: "test.emit_list", typeVersion: 1, params: { items: [{ id: 1, ok: true }] } },
                { id: "n_m", type: "core.merge", typeVersion: 1, params: mergeParams },
              ],
              connections: {
                n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
                n1: { main: [[{ node: "n_m", type: "main", index: 1 }]] },
              },
            },
            input: {},
          });
          assert.equal(res.status, "failed", `${mergeParams.mode}/${mergeParams.combineBy}: must reject nested proto`);
          assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
          assert.equal(({}).polluted, undefined);
        }
      }

      // Deep nesting (> 20) rejected fail-closed
      let deepObj = { leaf: "x" };
      for (let i = 0; i < 21; i += 1) {
        deepObj = { a: deepObj };
      }
      const deepRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: [deepObj] } },
            { id: "n_m", type: "core.merge", typeVersion: 1, params: { mode: "append" } },
          ],
          connections: {
            n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(deepRes.status, "failed");
      assert.equal(deepRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    });

    it("rejects expanded 7-key prototype blocklist (__defineGetter__, __lookupGetter__, __defineSetter__, __lookupSetter__) in mergeByFields paths and payloads", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });
      const getterSetterKeys = [
        "__defineGetter__",
        "__lookupGetter__",
        "__defineSetter__",
        "__lookupSetter__",
      ];

      for (const badKey of getterSetterKeys) {
        // 1. Forbidden key in combineByFields path
        const pathRes = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: [{ id: 1 }] } },
              { id: "n1", type: "test.emit_list", typeVersion: 1, params: { items: [{ id: 1 }] } },
              {
                id: "n_m",
                type: "core.merge",
                typeVersion: 1,
                params: {
                  mode: "combine",
                  combineBy: "combineByFields",
                  mergeByFields: [{ field1: `meta.${badKey}`, field2: "id" }],
                },
              },
            ],
            connections: {
              n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
              n1: { main: [[{ node: "n_m", type: "main", index: 1 }]] },
            },
          },
          input: {},
        });
        assert.equal(pathRes.status, "failed", `mergeByFields path ${badKey} must fail`);
        assert.equal(pathRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

        // 2. Forbidden key in incoming payload
        const payload = {};
        Object.defineProperty(payload, badKey, {
          value: { bad: true },
          enumerable: true,
          writable: true,
          configurable: true,
        });
        const payloadRes = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: [{ nested: payload }] } },
              { id: "n_m", type: "core.merge", typeVersion: 1, params: { mode: "append" } },
            ],
            connections: {
              n0: { main: [[{ node: "n_m", type: "main", index: 0 }]] },
            },
          },
          input: {},
        });
        assert.equal(payloadRes.status, "failed", `append payload ${badKey} must fail`);
        assert.equal(payloadRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }
    });

    it("enforces core.merge input-port bounds (index < numberInputs) and requires numberInputs === 2 for combineByFields (M8)", async () => {
      const { engine } = createTestFlowEngine();

      // 1. Default numberInputs (2): wiring port index 2 is rejected statically by validateFlow
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
                { id: "m", type: "core.merge", typeVersion: 1, params: { mode: "append" } },
              ],
              connections: {
                a: { main: [[{ node: "m", type: "main", index: 2 }]] },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_INPUT_PORT"
      );

      // 2. Explicit numberInputs: 3: wiring port index 3 is rejected statically by validateFlow
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
                { id: "m", type: "core.merge", typeVersion: 1, params: { mode: "append", numberInputs: 3 } },
              ],
              connections: {
                a: { main: [[{ node: "m", type: "main", index: 3 }]] },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_INPUT_PORT"
      );

      // 3. combineByFields requires numberInputs === 2
      const badCombineFields = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
            {
              id: "m",
              type: "core.merge",
              typeVersion: 1,
              params: {
                mode: "combine",
                combineBy: "combineByFields",
                numberInputs: 3,
                mergeByFields: [{ field1: "text", field2: "text" }],
              },
            },
          ],
          connections: {
            a: { main: [[{ node: "m", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(badCombineFields.status, "failed");
      assert.equal(badCombineFields.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    });

    it("rejects out-of-bounds wired ports at runtime when numberInputs is an expression and rejects invalid static numberInputs in validateFlow", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });

      // 1. Runtime port-bounds check when numberInputs is an expression (port 2 wired, expr resolves to 2)
      for (const mergeParams of [
        { mode: "append", numberInputs: "{{ $trigger.n }}" },
        { mode: "combine", combineBy: "combineByPosition", numberInputs: "{{ $trigger.n }}" },
      ]) {
        const res = await engine.runFlow({
          input: { n: 2 },
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n0", type: "test.emit_list", typeVersion: 1, params: { items: [{ a: 1 }] } },
              { id: "n1", type: "test.emit_list", typeVersion: 1, params: { items: [{ b: 2 }] } },
              { id: "n2", type: "test.emit_list", typeVersion: 1, params: { items: [{ c: 3 }] } },
              { id: "m", type: "core.merge", typeVersion: 1, params: mergeParams },
            ],
            connections: {
              n0: { main: [[{ node: "m", type: "main", index: 0 }]] },
              n1: { main: [[{ node: "m", type: "main", index: 1 }]] },
              n2: { main: [[{ node: "m", type: "main", index: 2 }]] },
            },
          },
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_INVALID_INPUT_PORT");
      }

      // 2. Static invalid non-expression numberInputs (0, -1, 1.5, "bad", null, 25 > maxInputs) rejected by validateFlow
      for (const badNum of [0, -1, 1.5, "bad", null, 25]) {
        await assert.rejects(
          () =>
            engine.validateFlow({
              flow: {
                schemaVersion: 1,
                nodes: [
                  { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
                  { id: "m", type: "core.merge", typeVersion: 1, params: { mode: "append", numberInputs: badNum } },
                ],
                connections: { a: { main: [[{ node: "m", type: "main", index: 0 }]] } },
              },
            }),
          (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID",
          `Expected FLOW_NODE_PARAMS_INVALID for static numberInputs=${JSON.stringify(badNum)}`
        );
      }
    });
  });
});
