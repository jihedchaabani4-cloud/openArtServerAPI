/**
 * Public-seam tests for `core.split_out@1` (n8n v1.1-style Split Out Public Base Node).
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

describe("System 7: Flow Engine — core.split_out@1 Split Out Base Node", () => {
  describe("1. Catalog contract", () => {
    it("exposes core.split_out@1 publicly as a single-output base node with n8n Split Out v1.1 metadata", async () => {
      const { engine } = createTestFlowEngine();
      const nodes = await engine.listNodeTypes();
      const splitOutNode = nodes.find((n) => n.name === "core.split_out");

      assert.ok(splitOutNode, "core.split_out must be registered in public node catalog");
      assert.equal(splitOutNode.version, 1);
      assert.equal(splitOutNode.visibility, "public");
      assert.equal(splitOutNode.layer, "base");
      assert.equal(splitOutNode.displayName, "Split Out");
      assert.equal(splitOutNode.category, "core");
      assert.deepEqual(splitOutNode.capabilities, ["core.split_out"]);
      assert.equal(splitOutNode.defaultTimeoutMs, 5_000);
      assert.deepEqual(splitOutNode.inputs, [
        { key: "main", type: "main", displayName: "Input", required: false },
      ]);
      assert.deepEqual(splitOutNode.outputs, [
        { key: "main", type: "main", displayName: "Output" },
      ]);
      assert.deepEqual(
        splitOutNode.properties.map((p) => p.key),
        ["fieldToSplitOut", "include", "fieldsToInclude", "options"]
      );
      assert.equal(splitOutNode.properties[1].default, "noOtherFields");
      assert.deepEqual(
        splitOutNode.properties[1].options.map((o) => o.value),
        ["noOtherFields", "allOtherFields", "selectedOtherFields"]
      );
    });
  });

  describe("2. Object & primitive arrays, include modes, dot paths, destinationFieldName, and disableDotNotation", () => {
    it("splits object arrays across noOtherFields, allOtherFields, and selectedOtherFields modes", async () => {
      const { engine } = createTestFlowEngine();
      const input = {
        jobId: "job-7",
        region: "EU",
        secret: "drop-me",
        scenes: [
          { id: "s1", prompt: "sunrise" },
          { id: "s2", prompt: "sunset" },
        ],
      };

      const runSplit = (params) =>
        engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_split", type: "core.split_out", typeVersion: 1, params }],
            connections: {},
          },
          input,
        });

      // noOtherFields (default): object elements become top-level items directly
      const noOther = await runSplit({ fieldToSplitOut: "scenes" });
      assert.equal(noOther.status, "completed");
      assert.deepEqual(noOther.finalOutput.n_split, [
        { id: "s1", prompt: "sunrise" },
        { id: "s2", prompt: "sunset" },
      ]);

      // allOtherFields: retains sibling parent fields and replaces split field with each element
      const allOther = await runSplit({ fieldToSplitOut: "scenes", include: "allOtherFields" });
      assert.equal(allOther.status, "completed");
      assert.deepEqual(allOther.finalOutput.n_split, [
        { jobId: "job-7", region: "EU", secret: "drop-me", scenes: { id: "s1", prompt: "sunrise" } },
        { jobId: "job-7", region: "EU", secret: "drop-me", scenes: { id: "s2", prompt: "sunset" } },
      ]);

      // selectedOtherFields: copies only listed parent fields + element
      const selectedOther = await runSplit({
        fieldToSplitOut: "scenes",
        include: "selectedOtherFields",
        fieldsToInclude: ["jobId", "region", "missingOptional"],
      });
      assert.equal(selectedOther.status, "completed");
      assert.deepEqual(selectedOther.finalOutput.n_split, [
        { jobId: "job-7", region: "EU", scenes: { id: "s1", prompt: "sunrise" } },
        { jobId: "job-7", region: "EU", scenes: { id: "s2", prompt: "sunset" } },
      ]);
    });

    it("splits primitive arrays, nested dot paths, destinationFieldName (simple & nested), and literal dotted keys via disableDotNotation", async () => {
      const { engine } = createTestFlowEngine();

      // Primitive array wrapped under leafName by default
      const primRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "images" } },
          ],
          connections: {},
        },
        input: { images: ["https://cdn/1.png", "https://cdn/2.png"] },
      });
      assert.equal(primRes.status, "completed");
      assert.deepEqual(primRes.finalOutput.n_split, [
        { images: "https://cdn/1.png" },
        { images: "https://cdn/2.png" },
      ]);

      // Nested dot-path fieldToSplitOut + nested destinationFieldName + allOtherFields cleanly strips original nested path
      const nestedRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_split",
              type: "core.split_out",
              typeVersion: 1,
              params: {
                fieldToSplitOut: "data.scenes",
                include: "allOtherFields",
                options: { destinationFieldName: "current.scene" },
              },
            },
          ],
          connections: {},
        },
        input: {
          title: "Trailer",
          data: {
            fps: 24,
            scenes: [{ shot: 1 }, { shot: 2 }],
          },
        },
      });
      assert.equal(nestedRes.status, "completed");
      assert.deepEqual(nestedRes.finalOutput.n_split, [
        { title: "Trailer", data: { fps: 24 }, current: { scene: { shot: 1 } } },
        { title: "Trailer", data: { fps: 24 }, current: { scene: { shot: 2 } } },
      ]);

      // Simple destinationFieldName with noOtherFields wraps object elements too
      const destWrapRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_split",
              type: "core.split_out",
              typeVersion: 1,
              params: {
                fieldToSplitOut: "data.scenes",
                options: { destinationFieldName: "sceneItem" },
              },
            },
          ],
          connections: {},
        },
        input: { data: { scenes: [{ shot: 1 }, { shot: 2 }] } },
      });
      assert.equal(destWrapRes.status, "completed");
      assert.deepEqual(destWrapRes.finalOutput.n_split, [
        { sceneItem: { shot: 1 } },
        { sceneItem: { shot: 2 } },
      ]);

      // disableDotNotation: true matches literal dotted keys
      const literalDotRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_split",
              type: "core.split_out",
              typeVersion: 1,
              params: {
                fieldToSplitOut: "media.urls",
                options: { disableDotNotation: true, destinationFieldName: "out.url" },
              },
            },
          ],
          connections: {},
        },
        input: { "media.urls": ["u1", "u2"] },
      });
      assert.equal(literalDotRes.status, "completed");
      assert.deepEqual(literalDotRes.finalOutput.n_split, [
        { "out.url": "u1" },
        { "out.url": "u2" },
      ]);
    });
  });

  describe("3. End-to-end pipeline, multi-item flattening, empty/missing skip, and FLOW_SPLIT_OUT_NOT_ARRAY", () => {
    it("composes core.split_out@1 -> core.filter@1 -> core.set@1 end-to-end producing a multi-item finalOutput array", async () => {
      const { engine } = createTestFlowEngine();
      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_split",
              type: "core.split_out",
              typeVersion: 1,
              params: {
                fieldToSplitOut: "storyboard.shots",
                include: "selectedOtherFields",
                fieldsToInclude: ["projectId"],
                options: { destinationFieldName: "shot" },
              },
            },
            {
              id: "n_filter",
              type: "core.filter",
              typeVersion: 1,
              params: {
                conditions: [{ leftValue: "{{ $json.shot.approved }}", operator: "equals", rightValue: true }],
              },
            },
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "projectId", value: "{{ $json.projectId }}" },
                  { name: "prompt", value: "[#{{ $itemIndex }}] {{ $json.shot.prompt }}" },
                ],
              },
            },
          ],
          connections: {
            n_split: { main: [[{ node: "n_filter", type: "main", index: 0 }]] },
            n_filter: { main: [[{ node: "n_set", type: "main", index: 0 }]] },
          },
        },
        input: {
          projectId: "proj-9",
          storyboard: {
            shots: [
              { prompt: "hero enters", approved: true },
              { prompt: "cut scene", approved: false },
              { prompt: "final duel", approved: true },
            ],
          },
        },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.n_set, [
        { projectId: "proj-9", prompt: "[#0] hero enters" },
        { projectId: "proj-9", prompt: "[#1] final duel" },
      ]);
    });

    it("flattens multiple incoming items into one stream, skips downstream on empty/missing arrays, and honors alwaysOutputData: true", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });

      // Multi-item flattening (including one item with missing field skipped gracefully)
      const flatRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_src",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { group: "A", tags: ["t1", "t2"] },
                  { group: "B" },
                  { group: "C", tags: ["t3"] },
                ],
              },
            },
            {
              id: "n_split",
              type: "core.split_out",
              typeVersion: 1,
              params: {
                fieldToSplitOut: "tags",
                include: "allOtherFields",
                options: { destinationFieldName: "tag" },
              },
            },
          ],
          connections: {
            n_src: { main: [[{ node: "n_split", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(flatRes.status, "completed");
      assert.deepEqual(flatRes.finalOutput.n_split, [
        { group: "A", tag: "t1" },
        { group: "A", tag: "t2" },
        { group: "C", tag: "t3" },
      ]);

      // Empty array cascades skip to downstream; alwaysOutputData: true lets downstream run
      const makeEmptyFlow = (alwaysOutputData) => ({
        schemaVersion: 1,
        nodes: [
          {
            id: "n_split",
            type: "core.split_out",
            typeVersion: 1,
            ...(alwaysOutputData ? { alwaysOutputData: true } : {}),
            params: { fieldToSplitOut: "items" },
          },
          { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "after" } },
        ],
        connections: {
          n_split: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
        },
      });

      const emptySkipped = await engine.runFlow({ flow: makeEmptyFlow(false), input: { items: [] } });
      assert.equal(emptySkipped.status, "completed");
      assert.deepEqual(emptySkipped.finalOutput, {});
      assert.equal(emptySkipped.nodeSummaries.n_after.status, "skipped");

      const emptyAlways = await engine.runFlow({ flow: makeEmptyFlow(true), input: { items: [] } });
      assert.equal(emptyAlways.status, "completed");
      assert.deepEqual(emptyAlways.finalOutput, { n_after: { text: "after" } });
    });

    it("fails with FLOW_SPLIT_OUT_NOT_ARRAY on non-array fields (null, scalar, object) and routes cleanly via onError: 'continueErrorOutput'", async () => {
      const { engine } = createTestFlowEngine();

      for (const nonArray of [null, "not-an-array", 42, { a: 1 }]) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
            ],
            connections: {},
          },
          input: { items: nonArray },
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_SPLIT_OUT_NOT_ARRAY");
        assert.equal(res.errorSummary.nodeId, "n_split");
      }

      // Catchable via onError: "continueErrorOutput"
      const caughtRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_split",
              type: "core.split_out",
              typeVersion: 1,
              onError: "continueErrorOutput",
              params: { fieldToSplitOut: "items" },
            },
            { id: "n_ok", type: "core.text", typeVersion: 1, params: { text: "ok" } },
            { id: "n_err", type: "core.text", typeVersion: 1, params: { text: "err:{{ $json.error.code }}" } },
          ],
          connections: {
            n_split: {
              main: [
                [{ node: "n_ok", type: "main", index: 0 }],
                [{ node: "n_err", type: "main", index: 0 }],
              ],
            },
          },
        },
        input: { items: "oops" },
      });
      assert.equal(caughtRes.status, "completed");
      assert.equal(caughtRes.nodeSummaries.n_ok.status, "skipped");
      assert.deepEqual(caughtRes.finalOutput, { n_err: { text: "err:FLOW_SPLIT_OUT_NOT_ARRAY" } });
    });
  });

  describe("4. Security, limits, and Date preservation", () => {
    it("enforces MAX_SPLIT_OUT_ITEMS (1000), MAX_DOT_DEPTH (10), MAX_NESTING_DEPTH (20), prototype-key blocking, and Date preservation", async () => {
      const { engine } = createTestFlowEngine();

      // > 1000 items -> FLOW_SPLIT_OUT_LIMIT_EXCEEDED
      const overCap = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
          ],
          connections: {},
        },
        input: { items: Array.from({ length: 1001 }, (_, i) => ({ i })) },
      });
      assert.equal(overCap.status, "failed");
      assert.equal(overCap.errorSummary.code, "FLOW_SPLIT_OUT_LIMIT_EXCEEDED");

      // Invalid params: missing fieldsToInclude, dot depth > 10, prototype keys in paths, unknown keys
      const invalidParamCases = [
        { include: "selectedOtherFields", fieldToSplitOut: "items" },
        { fieldToSplitOut: "a.b.c.d.e.f.g.h.i.j.k" },
        { fieldToSplitOut: "safe.__proto__.items" },
        { fieldToSplitOut: "items", options: { destinationFieldName: "constructor.out" } },
        { fieldToSplitOut: "items", include: "selectedOtherFields", fieldsToInclude: ["nested.prototype"] },
        { fieldToSplitOut: "items", extraBogus: true },
      ];
      for (const params of invalidParamCases) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_split", type: "core.split_out", typeVersion: 1, params }],
            connections: {},
          },
          input: { items: [1] },
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }

      // Prototype keys inside array elements AND parent sibling fields fail closed
      const protoInElement = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
          ],
          connections: {},
        },
        input: { items: [JSON.parse('{"__proto__":{"polluted":true},"ok":1}')] },
      });
      assert.equal(protoInElement.status, "failed");
      assert.equal(protoInElement.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      assert.equal(({}).polluted, undefined);

      const protoInParent = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_split",
              type: "core.split_out",
              typeVersion: 1,
              params: { fieldToSplitOut: "items", include: "allOtherFields" },
            },
          ],
          connections: {},
        },
        input: {
          items: [{ id: 1 }],
          meta: JSON.parse('{"__proto__":{"polluted":true}}'),
        },
      });
      assert.equal(protoInParent.status, "failed");
      assert.equal(protoInParent.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      assert.equal(({}).polluted, undefined);

      // Nesting depth > 20 fails closed
      let deepObj = { leaf: "x" };
      for (let i = 0; i < 21; i += 1) {
        deepObj = { a: deepObj };
      }
      const deepRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
          ],
          connections: {},
        },
        input: { items: [deepObj] },
      });
      assert.equal(deepRes.status, "failed");
      assert.equal(deepRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // Preserves Date instances in both split elements and included parent fields
      const createdAt = new Date("2026-09-01T10:00:00.000Z");
      const shotAt = new Date("2026-09-02T12:00:00.000Z");
      const dateRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_split",
              type: "core.split_out",
              typeVersion: 1,
              params: { fieldToSplitOut: "shots", include: "allOtherFields" },
            },
          ],
          connections: {},
        },
        input: {
          createdAt,
          shots: [{ at: shotAt }, { at: shotAt }],
        },
      });
      assert.equal(dateRes.status, "completed");
      assert.equal(dateRes.finalOutput.n_split.length, 2);
      assert.ok(dateRes.finalOutput.n_split[0].createdAt instanceof Date);
      assert.ok(dateRes.finalOutput.n_split[0].shots.at instanceof Date);
      assert.equal(dateRes.finalOutput.n_split[0].createdAt.toISOString(), createdAt.toISOString());
      assert.equal(dateRes.finalOutput.n_split[0].shots.at.toISOString(), shotAt.toISOString());
    });
  });
});
