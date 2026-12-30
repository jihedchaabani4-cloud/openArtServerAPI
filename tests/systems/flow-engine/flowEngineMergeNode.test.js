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
      assert.equal(mergeNode.visibility, "public");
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
          visibility: "public",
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
        description: {
          name: "test.collect_all",
          version: 1,
          visibility: "public",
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
      const makeChooseFlow = (useDataOfInput) => ({
        schemaVersion: 1,
        nodes: [
          { id: "n_a", type: "core.text", typeVersion: 1, params: { text: "from-0" } },
          { id: "n_b", type: "core.text", typeVersion: 1, params: { text: "from-1" } },
          {
            id: "n_merge",
            type: "core.merge",
            typeVersion: 1,
            params: { mode: "chooseBranch", useDataOfInput },
          },
          { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "got:{{ $json.text }}" } },
        ],
        connections: {
          n_a: { main: [[{ node: "n_merge", type: "main", index: 0 }]] },
          n_b: { main: [[{ node: "n_merge", type: "main", index: 1 }]] },
          n_merge: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
        },
      });

      const pick1 = await engine.runFlow({ flow: makeChooseFlow(1), input: {} });
      assert.equal(pick1.status, "completed");
      assert.deepEqual(pick1.finalOutput, { n_after: { text: "got:from-1" } });

      // Port 2 has no wired input -> returns empty branch, cleanly skipping n_after
      const pickEmpty = await engine.runFlow({ flow: makeChooseFlow(2), input: {} });
      assert.equal(pickEmpty.status, "completed");
      assert.deepEqual(pickEmpty.finalOutput, {});
      assert.equal(pickEmpty.nodeSummaries.n_after.status, "skipped");
    });
  });

  describe("4. Security, validation, and V1 fan-in invariant preservation", () => {
    it("still rejects fan-in on single-input nodes, detects cycles through core.merge, and blocks prototype paths", async () => {
      const { engine } = createTestFlowEngine();

      // Single-input node (core.text) MUST still reject fan-in
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
                { id: "b", type: "core.text", typeVersion: 1, params: { text: "2" } },
                { id: "c", type: "core.text", typeVersion: 1, params: { text: "3" } },
              ],
              connections: {
                a: { main: [[{ node: "c", type: "main", index: 0 }]] },
                b: { main: [[{ node: "c", type: "main", index: 0 }]] },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FAN_IN_UNSUPPORTED"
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
});
