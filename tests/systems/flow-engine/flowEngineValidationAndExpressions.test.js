import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FlowValidationError,
  FlowInfrastructureError,
  isFlowEngineError,
  isTransientFlowError,
} from "#flow-engine/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

function assertPortsUntouched({ queue, activeRuns, history }) {
  assert.equal(queue.getEnqueuedJobs().length, 0, "Queue must not receive jobs on rejected startRun");
  assert.deepEqual(activeRuns.dump(), {}, "ActiveRunsStore must stay empty on rejected startRun");
  assert.deepEqual(history.getAllRows(), [], "RunHistory repository must stay empty on rejected startRun");
}

function makeOrderTrackingNode(log) {
  return {
    description: {
      name: "test.record",
      version: 1,
      visibility: "public",
      displayName: "Order Tracker",
    },
    paramsSchema: {
      safeParse(v) {
        return { success: true, data: v ?? {} };
      },
    },
    async execute(ctx) {
      log.push(ctx.nodeId);
      return {
        kind: "output",
        outputs: [[{ json: { node: ctx.nodeId, params: ctx.params, upstream: ctx.getInputItem(0)?.json ?? null } }]],
      };
    },
  };
}

describe("System 7: Flow Engine — V1 DAG Validation, System Node Gate & Zero-Eval Expressions (#51)", () => {
  describe("V1 Flow schema & DAG topology validation", () => {
    it("synchronously rejects invalid Flow schemas and unknown (type, typeVersion) before touching ports", async () => {
      const invalidCases = [
        { name: "null flow", flow: null },
        { name: "wrong schemaVersion", flow: { schemaVersion: 2, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }], connections: {} } },
        { name: "timeoutSeconds = 0", flow: { schemaVersion: 1, settings: { timeoutSeconds: 0 }, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }], connections: {} } },
        { name: "timeoutSeconds > 1800", flow: { schemaVersion: 1, settings: { timeoutSeconds: 1801 }, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }], connections: {} } },
        { name: "float timeoutSeconds", flow: { schemaVersion: 1, settings: { timeoutSeconds: 12.5 }, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }], connections: {} } },
        { name: "empty nodes", flow: { schemaVersion: 1, nodes: [], connections: {} } },
        { name: "non-integer typeVersion", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1.5, params: { text: "a" } }], connections: {} } },
        { name: "typeVersion = 0", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 0, params: { text: "a" } }], connections: {} } },
        { name: "duplicate node IDs", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }, { id: "n1", type: "core.text", typeVersion: 1, params: { text: "b" } }], connections: {} } },
        { name: "unknown node type", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.nonexistent", typeVersion: 1, params: {} }], connections: {} } },
        { name: "unregistered typeVersion", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 99, params: { text: "a" } }], connections: {} } },
        { name: "unknown connection source", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }], connections: { ghost: { main: [[{ node: "n1", type: "main", index: 0 }]] } } } },
        { name: "unknown connection target", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }], connections: { n1: { main: [[{ node: "ghost", type: "main", index: 0 }]] } } } },
        { name: "unsupported connection channel", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }, { id: "n2", type: "core.text", typeVersion: 1, params: { text: "b" } }], connections: { n1: { error: [[{ node: "n2", type: "main", index: 0 }]] } } } },
      ];

      for (const tc of invalidCases) {
        const harness = createTestFlowEngine();
        await assert.rejects(
          () => harness.engine.addJob({ userId: "u-val", flow: tc.flow }),
          (err) => err instanceof FlowValidationError && err.kind === "permanent" && !isTransientFlowError(err),
          `Expected FlowValidationError for case: ${tc.name}`
        );
        assertPortsUntouched(harness);
      }
    });

    it("rejects forbidden prototype keys as node.id (__proto__, constructor, prototype, getter/setter hooks) before touching ports", async () => {
      const forbiddenIds = [
        "__proto__",
        "constructor",
        "prototype",
        "__defineGetter__",
        "__lookupGetter__",
        "__defineSetter__",
        "__lookupSetter__",
      ];

      for (const badId of forbiddenIds) {
        const harness = createTestFlowEngine();
        await assert.rejects(
          () =>
            harness.engine.addJob({
              userId: "u-proto-id",
              flow: {
                schemaVersion: 1,
                nodes: [{ id: badId, type: "core.text", typeVersion: 1, params: { text: "hello" } }],
                connections: {},
              },
            }),
          (err) =>
            err instanceof FlowValidationError &&
            err.code === "FLOW_SCHEMA_INVALID" &&
            err.kind === "permanent" &&
            !isTransientFlowError(err),
          `Expected FlowValidationError for forbidden node.id="${badId}"`
        );
        assertPortsUntouched(harness);
      }
    });

    it("rejects graphs exceeding 50 nodes with FLOW_LIMIT_EXCEEDED and accepts exactly 50 nodes", async () => {
      const makeChain = (count) => {
        const nodes = [];
        const connections = {};
        for (let i = 1; i <= count; i += 1) {
          nodes.push({ id: `n${i}`, type: "core.text", typeVersion: 1, params: { text: `step-${i}` } });
          if (i < count) {
            connections[`n${i}`] = { main: [[{ node: `n${i + 1}`, type: "main", index: 0 }]] };
          }
        }
        return { schemaVersion: 1, settings: { timeoutSeconds: 60 }, nodes, connections };
      };

      const harness51 = createTestFlowEngine();
      await assert.rejects(
        () => harness51.engine.addJob({ userId: "u-limit", flow: makeChain(51) }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_LIMIT_EXCEEDED" && err.kind === "permanent"
      );
      assertPortsUntouched(harness51);

      const harness50 = createTestFlowEngine();
      const worker = await harness50.engine.consumeJobs();
      try {
        const accepted = await harness50.engine.addJob({ userId: "u-limit", flow: makeChain(50) });
        assert.equal(accepted.status, "pending");
        await harness50.queue.drain();
        const view = await harness50.engine.getStatus({ userId: "u-limit", runId: accepted.runId });
        assert.equal(view.status, "completed");
        assert.deepEqual(view.finalOutput, { n50: { text: "step-50" } });
        assert.equal(Object.keys(view.nodeSummaries).length, 50);
      } finally {
        await worker.stop();
      }
    });

    it("rejects cyclic graphs (self-loop, 2-node cycle, lasso cycle) with CYCLE_DETECTED before touching ports", async () => {
      const cyclicFlows = [
        {
          name: "self-loop",
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }],
            connections: { n1: { main: [[{ node: "n1", type: "main", index: 0 }]] } },
          },
        },
        {
          name: "2-node cycle",
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "a", type: "core.text", typeVersion: 1, params: { text: "a" } },
              { id: "b", type: "core.text", typeVersion: 1, params: { text: "b" } },
            ],
            connections: {
              a: { main: [[{ node: "b", type: "main", index: 0 }]] },
              b: { main: [[{ node: "a", type: "main", index: 0 }]] },
            },
          },
        },
        {
          name: "lasso cycle reachable from root",
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "start", type: "core.text", typeVersion: 1, params: { text: "s" } },
              { id: "a", type: "core.text", typeVersion: 1, params: { text: "a" } },
              { id: "b", type: "core.text", typeVersion: 1, params: { text: "b" } },
            ],
            connections: {
              start: { main: [[{ node: "a", type: "main", index: 0 }]] },
              a: { main: [[{ node: "b", type: "main", index: 0 }]] },
              b: { main: [[{ node: "a", type: "main", index: 0 }]] },
            },
          },
        },
      ];

      for (const tc of cyclicFlows) {
        const harness = createTestFlowEngine();
        await assert.rejects(
          () => harness.engine.addJob({ userId: "u-cycle", flow: tc.flow }),
          (err) => err instanceof FlowValidationError && err.code === "CYCLE_DETECTED" && err.kind === "permanent",
          `Expected CYCLE_DETECTED for ${tc.name}`
        );
        assertPortsUntouched(harness);
      }
    });

    it("supports n8n-native fan-in (branch reconvergence & multi-branch runs) while still rejecting duplicate identical edges with FLOW_DUPLICATE_CONNECTION", async () => {
      const harness = createTestFlowEngine();

      // 1. Mutually exclusive core.if branches reconverging into a single-input node (zero Merge needed!)
      const reconvergeFlow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "check",
            type: "core.if",
            typeVersion: 1,
            params: {
              conditions: [{ leftValue: "{{ $trigger.mode }}", operator: "equals", rightValue: "fast" }],
            },
          },
          { id: "fast_branch", type: "core.text", typeVersion: 1, params: { text: "FAST" } },
          { id: "slow_branch", type: "core.text", typeVersion: 1, params: { text: "SLOW" } },
          { id: "finish", type: "core.text", typeVersion: 1, params: { text: "DONE:{{ $json.text }}" } },
        ],
        connections: {
          check: {
            main: [
              [{ node: "fast_branch", type: "main", index: 0 }],
              [{ node: "slow_branch", type: "main", index: 0 }],
            ],
          },
          fast_branch: { main: [[{ node: "finish", type: "main", index: 0 }]] },
          slow_branch: { main: [[{ node: "finish", type: "main", index: 0 }]] },
        },
      };

      const fastRun = await harness.engine.runFlow({ flow: reconvergeFlow, input: { mode: "fast" } });
      assert.equal(fastRun.status, "completed");
      assert.deepEqual(fastRun.finalOutput, { finish: { text: "DONE:FAST" } });
      assert.equal(fastRun.nodeSummaries.fast_branch.status, "completed");
      assert.equal(fastRun.nodeSummaries.slow_branch.status, "skipped");
      assert.equal(fastRun.nodeSummaries.finish.status, "completed");

      const slowRun = await harness.engine.runFlow({ flow: reconvergeFlow, input: { mode: "slow" } });
      assert.equal(slowRun.status, "completed");
      assert.deepEqual(slowRun.finalOutput, { finish: { text: "DONE:SLOW" } });
      assert.equal(slowRun.nodeSummaries.fast_branch.status, "skipped");
      assert.equal(slowRun.nodeSummaries.slow_branch.status, "completed");
      assert.equal(slowRun.nodeSummaries.finish.status, "completed");

      // 2. Diamond fan-in executes target once per active incoming branch (n8n multi-run semantics)
      const diamondRes = await harness.engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "root", type: "core.text", typeVersion: 1, params: { text: "r" } },
            { id: "left", type: "core.text", typeVersion: 1, params: { text: "L" } },
            { id: "right", type: "core.text", typeVersion: 1, params: { text: "R" } },
            { id: "join", type: "core.text", typeVersion: 1, params: { text: "got:{{ $json.text }}" } },
          ],
          connections: {
            root: {
              main: [[{ node: "left", type: "main", index: 0 }, { node: "right", type: "main", index: 0 }]],
            },
            left: { main: [[{ node: "join", type: "main", index: 0 }]] },
            right: { main: [[{ node: "join", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(diamondRes.status, "completed");
      assert.deepEqual(diamondRes.finalOutput.join, [{ text: "got:L" }, { text: "got:R" }]);

      // 3. Duplicate identical edge from same source/port to same target/port MUST still be rejected
      const dupHarness = createTestFlowEngine();
      await assert.rejects(
        () =>
          dupHarness.engine.addJob({
            userId: "u-dup-edge",
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "a", type: "core.text", typeVersion: 1, params: { text: "a" } },
                { id: "b", type: "core.text", typeVersion: 1, params: { text: "b" } },
              ],
              connections: {
                a: { main: [[{ node: "b", type: "main", index: 0 }, { node: "b", type: "main", index: 0 }]] },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_DUPLICATE_CONNECTION" && err.kind === "permanent"
      );
      assertPortsUntouched(dupHarness);
    });

    it("executes linear chains (even when declared out of topological order) and fan-out DAGs sequentially and collects all terminal leaves in finalOutput", async () => {
      const executionLog = [];
      const harness = createTestFlowEngine({
        extraNodes: [makeOrderTrackingNode(executionLog)],
      });
      const worker = await harness.engine.consumeJobs();

      try {
        // 1. Out-of-order linear chain: declared [n3, n1, n2], connected n1 -> n2 -> n3
        const linearFlow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            { id: "n3", type: "test.record", typeVersion: 1, params: { label: "third" } },
            { id: "n1", type: "test.record", typeVersion: 1, params: { label: "first" } },
            { id: "n2", type: "test.record", typeVersion: 1, params: { label: "second" } },
          ],
          connections: {
            n1: { main: [[{ node: "n2", type: "main", index: 0 }]] },
            n2: { main: [[{ node: "n3", type: "main", index: 0 }]] },
          },
        };

        const linearRun = await harness.engine.addJob({ userId: "u-dag", flow: linearFlow, input: { seed: "go" } });
        await harness.queue.drain();
        assert.deepEqual(executionLog, ["n1", "n2", "n3"]);

        const linearView = await harness.engine.getStatus({ userId: "u-dag", runId: linearRun.runId });
        assert.equal(linearView.status, "completed");
        assert.deepEqual(Object.keys(linearView.finalOutput), ["n3"]);
        assert.equal(linearView.finalOutput.n3.upstream.node, "n2");
        assert.equal(linearView.finalOutput.n3.upstream.upstream.node, "n1");
        assert.deepEqual(linearView.finalOutput.n3.upstream.upstream.upstream, { seed: "go" });

        // 2. Fan-out DAG with 3 terminal leaves: root -> branchA -> leafA1 & leafA2, root -> branchB
        executionLog.length = 0;
        const fanOutFlow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            { id: "leafA2", type: "core.text", typeVersion: 1, params: { text: "leaf-a2" } },
            { id: "branchB", type: "core.text", typeVersion: 1, params: { text: "branch-b" } },
            { id: "root", type: "core.text", typeVersion: 1, params: { text: "root-out" } },
            { id: "branchA", type: "core.text", typeVersion: 1, params: { text: "branch-a" } },
            { id: "leafA1", type: "core.text", typeVersion: 1, params: { text: "leaf-a1" } },
          ],
          connections: {
            root: {
              main: [[{ node: "branchA", type: "main", index: 0 }, { node: "branchB", type: "main", index: 0 }]],
            },
            branchA: {
              main: [[{ node: "leafA1", type: "main", index: 0 }, { node: "leafA2", type: "main", index: 0 }]],
            },
          },
        };

        const fanOutRun = await harness.engine.addJob({ userId: "u-dag", flow: fanOutFlow });
        await harness.queue.drain();
        const fanOutView = await harness.engine.getStatus({ userId: "u-dag", runId: fanOutRun.runId });
        assert.equal(fanOutView.status, "completed");
        assert.deepEqual(Object.keys(fanOutView.finalOutput).sort(), ["branchB", "leafA1", "leafA2"]);
        assert.deepEqual(fanOutView.finalOutput, {
          branchB: { text: "branch-b" },
          leafA1: { text: "leaf-a1" },
          leafA2: { text: "leaf-a2" },
        });
      } finally {
        await worker.stop();
      }
    });
  });

  describe("NodeRegistry boot meta-schema & open custom node execution", () => {
    it("validates extraNodes through NodeRegistry boot meta-schema and rejects malformed or duplicate definitions", () => {
      const invalidBootCases = [
        { name: "non-array extraNodes", extraNodes: { bad: true } },
        { name: "non-canonical name", extraNodes: [{ description: { name: "BadName", version: 1, displayName: "Bad" }, paramsSchema: { safeParse: (v) => ({ success: true, data: v }) }, execute: async () => ({ outputs: [[]] }) }] },
        { name: "non-integer version", extraNodes: [{ description: { name: "sys.v", version: 1.5, displayName: "Bad" }, paramsSchema: { safeParse: (v) => ({ success: true, data: v }) }, execute: async () => ({ outputs: [[]] }) }] },
        { name: "function in description", extraNodes: [{ description: { name: "sys.fn", version: 1, displayName: "Bad", helper: () => {} }, paramsSchema: { safeParse: (v) => ({ success: true, data: v }) }, execute: async () => ({ outputs: [[]] }) }] },
        { name: "missing paramsSchema", extraNodes: [{ description: { name: "sys.noparams", version: 1, displayName: "Bad" }, execute: async () => ({ outputs: [[]] }) }] },
        { name: "missing execute", extraNodes: [{ description: { name: "sys.noexec", version: 1, displayName: "Bad" }, paramsSchema: { safeParse: (v) => ({ success: true, data: v }) } }] },
        { name: "duplicate built-in core.text@1", extraNodes: [{ description: { name: "core.text", version: 1, displayName: "Dup" }, paramsSchema: { safeParse: (v) => ({ success: true, data: v }) }, execute: async () => ({ outputs: [[]] }) }] },
      ];

      for (const tc of invalidBootCases) {
        assert.throws(
          () => createTestFlowEngine({ extraNodes: tc.extraNodes }),
          (err) => err instanceof FlowInfrastructureError && err.kind === "permanent",
          `Expected boot FlowInfrastructureError for ${tc.name}`
        );
      }
    });

    it("executes registered custom nodes directly without system-node gating", async () => {
      const customNode = {
        description: {
          name: "sys.audit",
          version: 1,
          displayName: "Custom Audit",
        },
        paramsSchema: {
          safeParse(v) {
            return { success: true, data: v ?? {} };
          },
        },
        async execute(ctx) {
          return {
            kind: "output",
            outputs: [[{ json: { audited: true, upstream: ctx.getInputItem(0)?.json?.text ?? null } }]],
          };
        },
      };

      const flowWithCustomNode = {
        schemaVersion: 1,
        settings: { timeoutSeconds: 60 },
        nodes: [
          { id: "n_pub", type: "core.text", typeVersion: 1, params: { text: "public-step" } },
          { id: "n_sys", type: "sys.audit", typeVersion: 1, params: {} },
        ],
        connections: {
          n_pub: { main: [[{ node: "n_sys", type: "main", index: 0 }]] },
        },
      };

      const harness = createTestFlowEngine({ extraNodes: [customNode] });
      const worker = await harness.engine.consumeJobs();
      try {
        const accepted = await harness.engine.addJob({
          userId: "u-sys",
          flow: flowWithCustomNode,
        });
        await harness.queue.drain();
        const view = await harness.engine.getStatus({ userId: "u-sys", runId: accepted.runId });
        assert.equal(view.status, "completed");
        assert.deepEqual(view.finalOutput, { n_sys: { audited: true, upstream: "public-step" } });
      } finally {
        await worker.stop();
      }
    });
  });

  describe("Zero-eval pre-execution expression resolution", () => {
    it("resolves $trigger, $json, and $node[\"id\"].json across linear chains and fan-out DAGs including nested dot-fields up to depth 12", async () => {
      const producerNode = {
        description: {
          name: "test.produce",
          version: 1,
          visibility: "public",
          displayName: "Produce Nested",
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute(ctx) {
          return {
            kind: "output",
            outputs: [[{ json: { text: ctx.params.text, meta: { tag: ctx.params.tag } } }]],
          };
        },
      };

      const harness = createTestFlowEngine({ extraNodes: [producerNode] });
      const worker = await harness.engine.consumeJobs();

      try {
        // Build 12-level nested trigger payload
        let deepObj = { leaf: "depth-12-ok" };
        for (let i = 11; i >= 1; i -= 1) {
          deepObj = { [`l${i}`]: deepObj };
        }
        const deepPath = Array.from({ length: 11 }, (_, i) => `l${i + 1}`).join(".") + ".leaf";

        const flow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            {
              id: "n-seed.1",
              type: "test.produce",
              typeVersion: 1,
              params: {
                text: "Hello {{ $trigger.user.name }}",
                tag: "{{ $trigger.meta.env }}",
              },
            },
            {
              id: "n_branch_json",
              type: "core.text",
              typeVersion: 1,
              params: {
                text: "Direct={{ $json.text }}|Tag={{ $json.meta.tag }}|Deep={{ $trigger." + deepPath + " }}",
              },
            },
            {
              id: "n_branch_node",
              type: "core.text",
              typeVersion: 1,
              params: {
                text: 'Ref={{ $node["n-seed.1"].json.text }}|Nested={{ $node["n-seed.1"].json.meta.tag }}|Plain={braces}',
              },
            },
          ],
          connections: {
            "n-seed.1": {
              main: [[
                { node: "n_branch_json", type: "main", index: 0 },
                { node: "n_branch_node", type: "main", index: 0 },
              ]],
            },
          },
        };

        const accepted = await harness.engine.addJob({
          userId: "u-expr",
          flow,
          input: {
            user: { name: "Ada" },
            meta: { env: "prod" },
            ...deepObj,
          },
        });
        await harness.queue.drain();

        const view = await harness.engine.getStatus({ userId: "u-expr", runId: accepted.runId });
        assert.equal(view.status, "completed");
        assert.deepEqual(view.finalOutput, {
          n_branch_json: { text: "Direct=Hello Ada|Tag=prod|Deep=depth-12-ok" },
          n_branch_node: { text: "Ref=Hello Ada|Nested=prod|Plain={braces}" },
        });
      } finally {
        await worker.stop();
      }
    });

    it("preserves native JSON types on standalone expressions recursively inside node.params and interpolates mixed strings before node.execute()", async () => {
      let receivedParams = null;

      const captureNode = {
        description: {
          name: "test.capture",
          version: 1,
          visibility: "public",
          displayName: "Capture Params",
        },
        paramsSchema: {
          safeParse(v) {
            // Verify native types were ALREADY resolved BEFORE paramsSchema validation & execute()
            if (typeof v.count !== "number" || typeof v.enabled !== "boolean" || !Array.isArray(v.tags)) {
              return { success: false, error: { issues: [{ message: "Expected native resolved types" }] } };
            }
            return { success: true, data: v };
          },
        },
        async execute(ctx) {
          receivedParams = structuredClone(ctx.params);
          return { kind: "output", outputs: [[{ json: ctx.params }]] };
        },
      };

      const harness = createTestFlowEngine({ extraNodes: [captureNode] });
      const worker = await harness.engine.consumeJobs();

      try {
        const flow = {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_cap",
              type: "test.capture",
              typeVersion: 1,
              params: {
                count: "{{ $trigger.count }}",
                zero: "{{ $trigger.zero }}",
                enabled: "{{ $trigger.enabled }}",
                emptyStr: "{{ $trigger.emptyStr }}",
                tags: "{{ $trigger.tags }}",
                config: "{{ $trigger.config }}",
                nestedObj: {
                  innerNum: "{{ $trigger.count }}",
                  mixed: "count={{ $trigger.count }}, flag={{ $trigger.enabled }}",
                },
                nestedArr: ["{{ $trigger.count }}", "tag={{ $trigger.meta.label }}"],
                literalNum: 99,
              },
            },
          ],
          connections: {},
        };

        const accepted = await harness.engine.addJob({
          userId: "u-types",
          flow,
          input: {
            count: 42,
            zero: 0,
            enabled: false,
            emptyStr: "",
            tags: ["a", "b"],
            config: { retries: 0, mode: "fast" },
            meta: { label: "v1" },
          },
        });
        await harness.queue.drain();

        const view = await harness.engine.getStatus({ userId: "u-types", runId: accepted.runId });
        assert.equal(view.status, "completed");
        assert.strictEqual(receivedParams.count, 42);
        assert.strictEqual(receivedParams.zero, 0);
        assert.strictEqual(receivedParams.enabled, false);
        assert.strictEqual(receivedParams.emptyStr, "");
        assert.deepEqual(receivedParams.tags, ["a", "b"]);
        assert.deepEqual(receivedParams.config, { retries: 0, mode: "fast" });
        assert.deepEqual(receivedParams.nestedObj, { innerNum: 42, mixed: "count=42, flag=false" });
        assert.deepEqual(receivedParams.nestedArr, [42, "tag=v1"]);
        assert.strictEqual(receivedParams.literalNum, 99);
      } finally {
        await worker.stop();
      }
    });

    it("fails the node immediately with EXPRESSION_VALUE_MISSING on missing/undefined paths or inherited prototype keys and halts downstream nodes", async () => {
      const executed = [];
      const tracker = makeOrderTrackingNode(executed);
      const emptyProducer = {
        description: { name: "test.empty", version: 1, visibility: "public", displayName: "Empty" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          return { kind: "output", outputs: [[]] };
        },
      };

      const cases = [
        {
          name: "missing top-level trigger field",
          expr: "{{ $trigger.missingField }}",
          input: { present: "yes" },
        },
        {
          name: "missing nested field through null",
          expr: "{{ $trigger.user.name }}",
          input: { user: null },
        },
        {
          name: "inherited Object.prototype property (toString)",
          expr: "{{ $trigger.toString }}",
          input: { name: "alice" },
        },
        {
          name: "missing field in mixed string",
          expr: "Hello {{ $trigger.nope }}!",
          input: {},
        },
      ];

      for (const tc of cases) {
        executed.length = 0;
        const harness = createTestFlowEngine({ extraNodes: [tracker] });
        const worker = await harness.engine.consumeJobs();
        try {
          const flow = {
            schemaVersion: 1,
            nodes: [
              { id: "n_fail", type: "core.text", typeVersion: 1, params: { text: tc.expr } },
              { id: "n_after", type: "test.record", typeVersion: 1, params: {} },
            ],
            connections: {
              n_fail: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
            },
          };

          const { runId } = await harness.engine.addJob({ userId: "u-miss", flow, input: tc.input });
          await harness.queue.drain();

          const view = await harness.engine.getStatus({ userId: "u-miss", runId });
          assert.equal(view.status, "failed", `Expected failure for ${tc.name}`);
          assert.equal(view.errorSummary.code, "EXPRESSION_VALUE_MISSING", `Wrong code for ${tc.name}`);
          assert.equal(view.errorSummary.kind, "permanent");
          assert.equal(view.errorSummary.nodeId, "n_fail");
          assert.equal(view.errorSummary.message.includes(tc.expr.includes("{{") ? tc.expr.match(/\{\{.*?\}\}/)[0] : tc.expr), true, `Diagnostic must name unresolved expression for ${tc.name}`);
          assert.deepEqual(executed, [], "Downstream node must not execute after fail-fast expression failure");
        } finally {
          await worker.stop();
        }
      }

      // Missing $json.text when upstream emits {} (alwaysOutputData: true on 0-item emitter);
      // without alwaysOutputData, 0-item upstream cleanly skips downstream per n8n semantics.
      const harness = createTestFlowEngine({ extraNodes: [emptyProducer] });
      const worker = await harness.engine.consumeJobs();
      try {
        const skippedFlow = {
          schemaVersion: 1,
          nodes: [
            { id: "n_empty", type: "test.empty", typeVersion: 1, params: {} },
            { id: "n_read", type: "core.text", typeVersion: 1, params: { text: "{{ $json.text }}" } },
          ],
          connections: {
            n_empty: { main: [[{ node: "n_read", type: "main", index: 0 }]] },
          },
        };
        const { runId: skipRunId } = await harness.engine.addJob({ userId: "u-miss", flow: skippedFlow });
        await harness.queue.drain();
        const skipView = await harness.engine.getStatus({ userId: "u-miss", runId: skipRunId });
        assert.equal(skipView.status, "completed");
        assert.equal(skipView.nodeSummaries.n_read.status, "skipped");

        const flow = {
          schemaVersion: 1,
          nodes: [
            { id: "n_empty", type: "test.empty", typeVersion: 1, alwaysOutputData: true, params: {} },
            { id: "n_read", type: "core.text", typeVersion: 1, params: { text: "{{ $json.text }}" } },
          ],
          connections: {
            n_empty: { main: [[{ node: "n_read", type: "main", index: 0 }]] },
          },
        };
        const { runId } = await harness.engine.addJob({ userId: "u-miss", flow });
        await harness.queue.drain();
        const view = await harness.engine.getStatus({ userId: "u-miss", runId });
        assert.equal(view.status, "failed");
        assert.equal(view.errorSummary.code, "EXPRESSION_VALUE_MISSING");
        assert.equal(view.errorSummary.nodeId, "n_read");
        assert.equal(view.errorSummary.message.includes("{{ $json.text }}"), true);
      } finally {
        await worker.stop();
      }
    });
  });

  describe("Static pre-enqueue expression AST & reference validation", () => {
    it("synchronously rejects unknown node refs, self refs, and forward refs (even with reversed declaration order) before touching ports", async () => {
      const refCases = [
        {
          name: "unknown node reference",
          expectedCode: "UNKNOWN_NODE_REFERENCE",
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n1", type: "core.text", typeVersion: 1, params: { text: '{{ $node["ghost"].json.text }}' } },
            ],
            connections: {},
          },
        },
        {
          name: "self reference",
          expectedCode: "FORWARD_REFERENCE_FORBIDDEN",
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n1", type: "core.text", typeVersion: 1, params: { text: '{{ $node["n1"].json.text }}' } },
            ],
            connections: {},
          },
        },
        {
          name: "forward reference to later topological node",
          expectedCode: "FORWARD_REFERENCE_FORBIDDEN",
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n1", type: "core.text", typeVersion: 1, params: { text: '{{ $node["n2"].json.text }}' } },
              { id: "n2", type: "core.text", typeVersion: 1, params: { text: "later" } },
            ],
            connections: {
              n1: { main: [[{ node: "n2", type: "main", index: 0 }]] },
            },
          },
        },
        {
          name: "forward reference when later node is declared earlier in nodes array",
          expectedCode: "FORWARD_REFERENCE_FORBIDDEN",
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n2", type: "core.text", typeVersion: 1, params: { text: "later" } },
              { id: "n1", type: "core.text", typeVersion: 1, params: { text: '{{ $node["n2"].json.text }}' } },
            ],
            connections: {
              n1: { main: [[{ node: "n2", type: "main", index: 0 }]] },
            },
          },
        },
        {
          name: "forward reference nested inside params object/array",
          expectedCode: "FORWARD_REFERENCE_FORBIDDEN",
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n1",
                type: "core.text",
                typeVersion: 1,
                params: { text: "ok", extra: [{ nested: '{{ $node["n2"].json.text }}' }] },
              },
              { id: "n2", type: "core.text", typeVersion: 1, params: { text: "later" } },
            ],
            connections: {
              n1: { main: [[{ node: "n2", type: "main", index: 0 }]] },
            },
          },
        },
      ];

      for (const tc of refCases) {
        const harness = createTestFlowEngine();
        await assert.rejects(
          () => harness.engine.addJob({ userId: "u-static", flow: tc.flow }),
          (err) => err instanceof FlowValidationError && err.code === tc.expectedCode && err.kind === "permanent",
          `Expected ${tc.expectedCode} for ${tc.name}`
        );
        assertPortsUntouched(harness);
      }
    });

    it("synchronously rejects malformed syntax, disallowed roots/operators, prototype pollution, >2KB expressions, and AST depth >12", async () => {
      const syntaxCases = [
        { name: "unclosed {{", expr: "hello {{ $trigger.name", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "stray }}", expr: "hello }} world", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "nested {{", expr: "{{ {{ $trigger.a }} }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "empty {{ }}", expr: "{{   }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "$node missing .json", expr: '{{ $node["n0"].text }}', code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "unquoted $node[n0]", expr: "{{ $node[n0].json.text }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "empty $node id", expr: '{{ $node[""].json.text }}', code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "assignment operator", expr: "{{ $trigger.a = 1 }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "arrow function", expr: "{{ $trigger.a => 1 }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "unparenthesized ?? mixed with ||", expr: "{{ $trigger.a ?? $trigger.b || $trigger.c }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "disallowed Math.random()", expr: "{{ Math.random() }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "disallowed method .eval()", expr: "{{ $trigger.a.eval() }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "pipe operator", expr: "{{ $trigger.a | upper }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "function call", expr: "{{ $trigger.fn() }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "statement injection", expr: "{{ $trigger.a; foo() }}", code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "bracket indexing on $trigger", expr: '{{ $trigger["a"] }}', code: "EXPRESSION_SYNTAX_ERROR" },
        { name: "disallowed root $env", expr: "{{ $env.API_KEY }}", code: "EXPRESSION_DISALLOWED_ROOT" },
        { name: "disallowed root $vars", expr: "{{ $vars.token }}", code: "EXPRESSION_DISALLOWED_ROOT" },
        { name: "disallowed root $loop", expr: "{{ $loop.index }}", code: "EXPRESSION_DISALLOWED_ROOT" },
        { name: "disallowed root $media", expr: "{{ $media.url }}", code: "EXPRESSION_DISALLOWED_ROOT" },
        { name: "disallowed root process", expr: "{{ process.env.SECRET }}", code: "EXPRESSION_DISALLOWED_ROOT" },
        { name: "disallowed root globalThis", expr: "{{ globalThis.process }}", code: "EXPRESSION_DISALLOWED_ROOT" },
        { name: "prototype pollution __proto__", expr: "{{ $trigger.__proto__ }}", code: "EXPRESSION_FORBIDDEN_KEY" },
        { name: "prototype pollution constructor", expr: "{{ $trigger.constructor }}", code: "EXPRESSION_FORBIDDEN_KEY" },
        { name: "prototype pollution prototype", expr: "{{ $trigger.prototype }}", code: "EXPRESSION_FORBIDDEN_KEY" },
        { name: "prototype pollution __defineGetter__", expr: "{{ $trigger.__defineGetter__ }}", code: "EXPRESSION_FORBIDDEN_KEY" },
        { name: "prototype pollution __lookupGetter__", expr: "{{ $trigger.__lookupGetter__ }}", code: "EXPRESSION_FORBIDDEN_KEY" },
        { name: "nested prototype pollution", expr: "{{ $trigger.user.constructor.prototype }}", code: "EXPRESSION_FORBIDDEN_KEY" },
        { name: "$node prototype pollution", expr: '{{ $node["n0"].json.__proto__.polluted }}', code: "EXPRESSION_FORBIDDEN_KEY" },
        { name: "expression > 2048 bytes", expr: `{{ $trigger.${"a".repeat(2040)} }}`, code: "EXPRESSION_LIMIT_EXCEEDED" },
        { name: "AST depth 13 on $trigger", expr: `{{ $trigger.${Array.from({ length: 13 }, (_, i) => `f${i + 1}`).join(".")} }}`, code: "EXPRESSION_DEPTH_EXCEEDED" },
        { name: "AST depth 13 on $json", expr: `{{ $json.${Array.from({ length: 13 }, (_, i) => `f${i + 1}`).join(".")} }}`, code: "EXPRESSION_DEPTH_EXCEEDED" },
        { name: "AST depth 13 on $node", expr: `{{ $node["n0"].json.${Array.from({ length: 13 }, (_, i) => `f${i + 1}`).join(".")} }}`, code: "EXPRESSION_DEPTH_EXCEEDED" },
      ];

      for (const tc of syntaxCases) {
        const harness = createTestFlowEngine();
        const flow = {
          schemaVersion: 1,
          nodes: [
            { id: "n0", type: "core.text", typeVersion: 1, params: { text: "seed" } },
            { id: "n1", type: "core.text", typeVersion: 1, params: { text: tc.expr } },
          ],
          connections: {
            n0: { main: [[{ node: "n1", type: "main", index: 0 }]] },
          },
        };
        await assert.rejects(
          () => harness.engine.addJob({ userId: "u-sec", flow }),
          (err) => err instanceof FlowValidationError && err.code === tc.code && err.kind === "permanent",
          `Expected ${tc.code} for case: ${tc.name}`
        );
        assertPortsUntouched(harness);
      }

      // Bare roots ($json, $trigger, $node["id"].json) resolve objects, fail on missing root, and support ?? fallback
      const bareHarness = createTestFlowEngine();
      const bareRes = await bareHarness.engine.runFlow({
        userId: "u-bare",
        input: { a: 1 },
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n0", type: "core.set", typeVersion: 1, params: { mode: "raw", jsonOutput: { b: 2 } } },
            { id: "opt", type: "core.filter", typeVersion: 1, params: { conditions: [{ leftValue: 1, operator: "equals", rightValue: 2 }] } },
            {
              id: "out",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "fromJson", value: "{{ $json }}" },
                  { name: "fromTrig", value: "{{ $trigger }}" },
                  { name: "fromNode", value: '{{ $node["n0"].json }}' },
                  { name: "fallback", value: '{{ $node["opt"].json ?? $json }}' },
                ],
              },
            },
          ],
          connections: {
            n0: { main: [[{ node: "opt", type: "main", index: 0 }, { node: "out", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(bareRes.status, "completed");
      assert.deepEqual(bareRes.finalOutput.out, {
        fromJson: { b: 2 },
        fromTrig: { a: 1 },
        fromNode: { b: 2 },
        fallback: { b: 2 },
      });

      const missingRoot = await bareHarness.engine.runFlow({
        userId: "u-bare",
        input: {},
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "opt", type: "core.filter", typeVersion: 1, params: { conditions: [{ leftValue: 1, operator: "equals", rightValue: 2 }] } },
            { id: "n1", type: "core.set", typeVersion: 1, params: { mode: "raw", jsonOutput: '{{ $node["opt"].json }}' } },
          ],
          connections: {},
        },
      });
      assert.equal(missingRoot.status, "failed");
      assert.equal(missingRoot.errorSummary.code, "EXPRESSION_VALUE_MISSING");

      // Verify exact 2048-byte expression and large literal template with short expression are accepted
      const exactFieldLen = 2048 - "{{ $trigger. }}".length;
      const exactField = "x".repeat(exactFieldLen);
      assert.equal(Buffer.byteLength(`{{ $trigger.${exactField} }}`, "utf8"), 2048);

      const okHarness = createTestFlowEngine();
      const worker = await okHarness.engine.consumeJobs();
      try {
        const { runId } = await okHarness.engine.addJob({
          userId: "u-sec",
          input: { [exactField]: "fit-2kb", short: "ok" },
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_2k", type: "core.text", typeVersion: 1, params: { text: `{{ $trigger.${exactField} }}` } },
              { id: "n_big_tpl", type: "core.text", typeVersion: 1, params: { text: `${"z".repeat(4000)}:{{ $trigger.short }}` } },
            ],
            connections: {},
          },
        });
        await okHarness.queue.drain();
        const view = await okHarness.engine.getStatus({ userId: "u-sec", runId });
        assert.equal(view.status, "completed");
        assert.equal(view.finalOutput.n_2k.text, "fit-2kb");
        assert.equal(view.finalOutput.n_big_tpl.text, `${"z".repeat(4000)}:ok`);
      } finally {
        await worker.stop();
      }
    });
  });

  describe("core.text <= 65,536 UTF-8 byte guard on resolved payloads", () => {
    it("accepts exact 65,536 UTF-8 bytes (ASCII and 4-byte UTF-8 emoji) and rejects > 65,536 UTF-8 bytes after expression resolution", async () => {
      const executed = [];
      const tracker = makeOrderTrackingNode(executed);
      const byteCounterNode = {
        description: { name: "test.bytes", version: 1, visibility: "public", displayName: "Byte Counter" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute(ctx) {
          const text = ctx.params.text;
          return { kind: "output", outputs: [[{ json: { bytes: Buffer.byteLength(text, "utf8"), chars: text.length } }]] };
        },
      };

      const harness = createTestFlowEngine({ extraNodes: [tracker, byteCounterNode] });
      const worker = await harness.engine.consumeJobs();

      try {
        // 1. Exact 65,536 UTF-8 bytes via 16,384 4-byte emojis resolved through expression -> succeeds
        const exactEmoji = "😀".repeat(16_384);
        assert.equal(Buffer.byteLength(exactEmoji, "utf8"), 65_536);

        const okRun = await harness.engine.addJob({
          userId: "u-utf8",
          input: { payload: exactEmoji },
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_text", type: "core.text", typeVersion: 1, params: { text: "{{ $trigger.payload }}" } },
              { id: "n_count", type: "test.bytes", typeVersion: 1, params: { text: '{{ $node["n_text"].json.text }}' } },
            ],
            connections: {
              n_text: { main: [[{ node: "n_count", type: "main", index: 0 }]] },
            },
          },
        });
        await harness.queue.drain();
        const okView = await harness.engine.getStatus({ userId: "u-utf8", runId: okRun.runId });
        assert.equal(okView.status, "completed");
        assert.deepEqual(okView.finalOutput, { n_count: { bytes: 65_536, chars: 32_768 } });

        // 2. 65,540 UTF-8 bytes via multi-byte emoji mixed template fails fail-fast in expressionResolver (H9)
        executed.length = 0;
        const halfEmoji = "😀".repeat(8_192); // 32,768 bytes each
        const overEmojiRun = await harness.engine.addJob({
          userId: "u-utf8",
          input: { half: halfEmoji },
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_over", type: "core.text", typeVersion: 1, params: { text: "{{ $trigger.half }}{{ $trigger.half }}😀" } },
              { id: "n_after", type: "test.record", typeVersion: 1, params: {} },
            ],
            connections: {
              n_over: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
            },
          },
        });
        await harness.queue.drain();
        const overEmojiView = await harness.engine.getStatus({ userId: "u-utf8", runId: overEmojiRun.runId });
        assert.equal(overEmojiView.status, "failed");
        assert.equal(overEmojiView.errorSummary.code, "EXPRESSION_LIMIT_EXCEEDED");
        assert.equal(overEmojiView.errorSummary.kind, "permanent");
        assert.equal(overEmojiView.errorSummary.nodeId, "n_over");
        assert.deepEqual(executed, [], "Downstream node must not execute after mixed-template 64 KB overflow");

        // 3. 65,540 multi-byte UTF-8 bytes via standalone expression hits core.text's 64 KB byte cap
        const overStandaloneEmoji = await harness.engine.addJob({
          userId: "u-utf8",
          input: { payload: "😀".repeat(16_385) },
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_emoji_standalone", type: "core.text", typeVersion: 1, params: { text: "{{ $trigger.payload }}" } }],
            connections: {},
          },
        });
        await harness.queue.drain();
        const overStandaloneView = await harness.engine.getStatus({ userId: "u-utf8", runId: overStandaloneEmoji.runId });
        assert.equal(overStandaloneView.status, "failed");
        assert.equal(overStandaloneView.errorSummary.code, "FLOW_TEXT_LIMIT_EXCEEDED");
        assert.equal(overStandaloneView.errorSummary.nodeId, "n_emoji_standalone");

        // 4. 65,537 ASCII bytes via standalone expression -> fails
        const overAsciiRun = await harness.engine.addJob({
          userId: "u-utf8",
          input: { payload: "a".repeat(65_537) },
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_ascii", type: "core.text", typeVersion: 1, params: { text: "{{ $trigger.payload }}" } }],
            connections: {},
          },
        });
        await harness.queue.drain();
        const overAsciiView = await harness.engine.getStatus({ userId: "u-utf8", runId: overAsciiRun.runId });
        assert.equal(overAsciiView.status, "failed");
        assert.equal(overAsciiView.errorSummary.code, "FLOW_TEXT_LIMIT_EXCEEDED");
        assert.equal(overAsciiView.errorSummary.nodeId, "n_ascii");

        // 5. H9: Repeated interpolation (5x 40 KB) and >128 template segments both fail EXPRESSION_LIMIT_EXCEEDED
        const ampRes = await harness.engine.runFlow({
          userId: "u-utf8",
          input: { s: "x".repeat(40_000) },
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_amp",
                type: "core.text",
                typeVersion: 1,
                params: { text: "{{ $trigger.s }}{{ $trigger.s }}{{ $trigger.s }}{{ $trigger.s }}{{ $trigger.s }}" },
              },
            ],
            connections: {},
          },
        });
        assert.equal(ampRes.status, "failed");
        assert.equal(ampRes.errorSummary.code, "EXPRESSION_LIMIT_EXCEEDED");
        assert.equal(ampRes.errorSummary.nodeId, "n_amp");

        const tooManySegmentsTemplate = "{{ $trigger.a }} ".repeat(70); // 140 segments > MAX_TEMPLATE_SEGMENTS (128)
        await assert.rejects(
          () =>
            harness.engine.validateFlow({
              flow: {
                schemaVersion: 1,
                nodes: [{ id: "n_segs", type: "core.text", typeVersion: 1, params: { text: tooManySegmentsTemplate } }],
                connections: {},
              },
            }),
          (err) => err instanceof FlowValidationError && err.code === "EXPRESSION_LIMIT_EXCEEDED"
        );
      } finally {
        await worker.stop();
      }
    });
  });
});
