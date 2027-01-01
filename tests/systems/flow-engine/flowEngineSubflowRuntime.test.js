/**
 * System 7 (`flow-engine`) — n8n-Native Sub-Flow RAM Preloading & Isolated Child Runtime Tests (ADR-0023 / Rule R20).
 *
 * Strictly public-seam: imports ONLY `#flow-engine/tools`, `#shared`, `node:*`, and `tests/helpers/*`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as flowEngineTools from "#flow-engine/tools";
import {
  createFlowEngineSystem,
  FlowEngineError,
  FlowExecutionError,
  FlowInfrastructureError,
  FlowNotFoundError,
  FlowValidationError,
} from "#flow-engine/tools";
import { baseLogger, z } from "#shared";
import {
  createFakeClock,
  createInMemoryFlowLoader,
  createTestFlowEngine,
} from "../../helpers/flowEngineFakes.js";

function createTestSubflowNode({ maxOutputItems = 1000, onExecute = null } = {}) {
  return {
    description: {
      name: "test.subflow",
      version: 1,
      layer: "base",
      displayName: "Test Subflow Caller",
      category: "core",
      summary: "Test-only subflow caller exercising NodeRegistry hooks and ctx.subflow.",
      capabilities: ["test.subflow"],
      inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
      outputs: [{ key: "main", type: "main", displayName: "Output" }],
      properties: [],
    },
    executionMode: (node) => (node?.params?.mode === "each" ? "perItem" : "batch"),
    rawParamKeys: ["workflowJson"],
    literalEnumParams: {
      source: ["database", "parameter"],
      mode: ["once", "each"],
    },
    maxOutputItems,
    subflowRefExtractor(node) {
      const p = node?.params || {};
      const source = p.source ?? "database";
      if (source === "database") {
        if (typeof p.workflowId === "string" && (p.workflowId.includes("{{") || p.workflowId.includes("}}"))) {
          throw new FlowValidationError("workflowId cannot contain expressions", {
            code: "FLOW_SUBFLOW_ID_EXPRESSION_FORBIDDEN",
            nodeId: node.id,
          });
        }
        return [{ kind: "id", workflowId: p.workflowId }];
      }
      if (source === "parameter") {
        let parsed = p.workflowJson;
        if (typeof parsed === "string") {
          try {
            parsed = JSON.parse(parsed);
          } catch {
            throw new FlowValidationError("workflowJson must be valid JSON", {
              code: "FLOW_SUBFLOW_INVALID_TARGET",
              nodeId: node.id,
            });
          }
        }
        return [{ kind: "inline", flow: parsed }];
      }
      return [];
    },
    paramsSchema: z
      .object({
        source: z.enum(["database", "parameter"]).default("database"),
        workflowId: z.string().optional(),
        workflowJson: z.unknown().optional(),
        mode: z.enum(["once", "each"]).default("once"),
        input: z.record(z.string(), z.unknown()).optional(),
        forwardAllItems: z.boolean().optional(),
        timeoutMs: z.number().positive().optional(),
      })
      .strict(),
    async execute(ctx) {
      if (typeof onExecute === "function") {
        onExecute(ctx);
      }
      const target =
        ctx.params.source === "parameter"
          ? { workflowJson: ctx.params.workflowJson }
          : { workflowId: ctx.params.workflowId };
      const callArgs =
        ctx.params.forwardAllItems === true
          ? { ...target, items: ctx.getInputItems() }
          : { ...target, input: ctx.params.input ?? ctx.getInputItem(0)?.json ?? {} };
      const childItems = await ctx.subflow.run(callArgs);
      if (childItems.length === 0) {
        return { kind: "branch", outputs: [[]] };
      }
      return { kind: "output", outputs: [childItems] };
    },
  };
}

function createSecretSystemNode() {
  return {
    description: {
      name: "sys.secret_op",
      version: 1,
      layer: "base",
      displayName: "System Secret Op",
      category: "system",
      summary: "Test custom node for subflow execution.",
      capabilities: [],
      inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
      outputs: [{ key: "main", type: "main", displayName: "Output" }],
      properties: [],
    },
    paramsSchema: z.object({ tag: z.string().default("ok") }).strict(),
    async execute(ctx) {
      return { kind: "output", outputs: [[{ json: { secret: ctx.params.tag } }]] };
    },
  };
}

function createEmitManyNode() {
  return {
    description: {
      name: "test.emit_many",
      version: 1,
      layer: "base",
      displayName: "Emit Many Items",
      category: "core",
      summary: "Emits count items.",
      capabilities: [],
      inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
      outputs: [{ key: "main", type: "main", displayName: "Output" }],
      properties: [],
    },
    paramsSchema: z.object({ count: z.number().int().min(0).max(5000) }).strict(),
    async execute(ctx) {
      const out = [];
      for (let i = 0; i < ctx.params.count; i += 1) {
        out.push({ json: { idx: i } });
      }
      return { kind: "output", outputs: [out] };
    },
  };
}

function createClockStepNode(clock) {
  return {
    description: {
      name: "test.clock_step",
      version: 1,
      layer: "base",
      displayName: "Clock Step",
      category: "core",
      summary: "Advances fake clock by advanceMs.",
      capabilities: [],
      inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
      outputs: [{ key: "main", type: "main", displayName: "Output" }],
      properties: [],
    },
    paramsSchema: z.object({ advanceMs: z.number().int().min(0).default(0), label: z.string().default("step") }).strict(),
    async execute(ctx) {
      if (ctx.params.advanceMs > 0) {
        clock.advanceBy(ctx.params.advanceMs);
      }
      return { kind: "output", outputs: [[{ json: { label: ctx.params.label, timeoutMs: ctx.timeoutMs } }]] };
    },
  };
}

function createThrowingNode() {
  return {
    description: {
      name: "test.throw_err",
      version: 1,
      layer: "base",
      displayName: "Throw Error",
      category: "core",
      summary: "Throws a controlled error.",
      capabilities: [],
      inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
      outputs: [{ key: "main", type: "main", displayName: "Output" }],
      properties: [],
    },
    paramsSchema: z.object({ message: z.string().default("boom"), transient: z.boolean().default(false) }).strict(),
    async execute(ctx) {
      throw new FlowExecutionError(ctx.params.message, {
        code: "FLOW_EXECUTION_ERROR",
        kind: ctx.params.transient ? "transient" : "permanent",
        nodeId: ctx.nodeId,
      });
    },
  };
}

function makeTextFlow(text = "ok", nodeId = "leaf") {
  return {
    schemaVersion: 1,
    nodes: [{ id: nodeId, type: "core.text", typeVersion: 1, params: { text } }],
    connections: {},
  };
}

function makeCallerFlow(workflowId, { nodeId = "call_sub", mode = "once", extraParams = {} } = {}) {
  return {
    schemaVersion: 1,
    nodes: [
      {
        id: nodeId,
        type: "test.subflow",
        typeVersion: 1,
        params: { source: "database", workflowId, mode, ...extraParams },
      },
    ],
    connections: {},
  };
}

describe("Flow Engine Sub-Flow RAM Preloading & Isolated Child Runtime (ADR-0023)", () => {
  it("preserves exact sealed 24 exports, 15 handle keys, 13/14 ctx keys, 4-key validateFlow, and boot-validates nodeDef hooks", async () => {
    assert.equal(Object.keys(flowEngineTools).length, 24);

    let regularCtxKeys = null;
    let regularHasSubflow = null;
    let subflowCtxKeys = null;
    let subflowPortFrozen = null;

    const loader = createInMemoryFlowLoader({
      leaf_flow: { flow: makeTextFlow("hello-sub"), trust: "user" },
    });

    const { engine } = createTestFlowEngine({
      flowLoader: loader,
      extraNodes: [
        {
          description: {
            name: "test.regular_ctx",
            version: 1,
            layer: "base",
            displayName: "Regular Ctx Inspector",
            category: "core",
            summary: "Checks ctx keys for non-subflow nodes.",
            capabilities: [],
            inputs: [],
            outputs: [{ key: "main", type: "main", displayName: "Out" }],
            properties: [],
          },
          paramsSchema: z.object({}).strict(),
          async execute(ctx) {
            regularCtxKeys = Object.keys(ctx).sort();
            regularHasSubflow = "subflow" in ctx;
            return { kind: "output", outputs: [[{ json: { ok: true } }]] };
          },
        },
        createTestSubflowNode({
          onExecute(ctx) {
            subflowCtxKeys = Object.keys(ctx).sort();
            subflowPortFrozen = Object.isFrozen(ctx.subflow) && typeof ctx.subflow.run === "function";
          },
        }),
      ],
    });

    assert.equal(Object.keys(engine).length, 15);
    assert.equal(Object.isFrozen(engine), true);

    const flow = {
      schemaVersion: 1,
      nodes: [
        { id: "n_reg", type: "test.regular_ctx", typeVersion: 1, params: {} },
        { id: "n_sub", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: "leaf_flow" } },
      ],
      connections: {
        n_reg: { main: [[{ node: "n_sub", type: "main", index: 0 }]] },
      },
    };

    const validated = await engine.validateFlow({ flow });
    assert.deepEqual(validated, {
      valid: true,
      nodeOrder: ["n_reg", "n_sub"],
      nodeCount: 2,
      terminalNodeIds: ["n_sub"],
    });

    const run = await engine.runFlow({ flow, userId: "u-1" });
    assert.equal(run.status, "completed");
    assert.deepEqual(run.finalOutput, { n_sub: { text: "hello-sub" } });
    assert.equal(regularHasSubflow, false);
    assert.deepEqual(regularCtxKeys, [
      "evaluateParam",
      "getInputItem",
      "getInputItems",
      "getInputPorts",
      "logger",
      "models",
      "nodeId",
      "now",
      "params",
      "runId",
      "signal",
      "timeoutMs",
      "userId",
      "workspace",
    ]);
    assert.equal(subflowPortFrozen, true);
    assert.deepEqual(subflowCtxKeys, [
      "evaluateParam",
      "getInputItem",
      "getInputItems",
      "getInputPorts",
      "logger",
      "models",
      "nodeId",
      "now",
      "params",
      "runId",
      "signal",
      "subflow",
      "timeoutMs",
      "userId",
      "workspace",
    ]);

    // Boot-validation of strict 7-hook nodeDef contract (rejects unknown keys, top-level defaultTimeoutMs, and invalid hook types)
    const baseDef = {
      description: { name: "test.badhook", version: 1, displayName: "Bad Hook" },
      paramsSchema: z.object({}),
      execute: async () => ({ outputs: [[]] }),
    };
    const invalidOverrides = [
      { unknownHook: true },
      { defaultTimeoutMs: 5000 },
      { usesSubflow: true },
      { runPerItem: true },
      { isPerItem: () => true },
      { skipOnEmptyItems: true },
      { allowMultipleInputs: true },
      { executionMode: "invalid" },
      { executionMode: 123 },
      { isTrigger: "yes" },
      { allowMissingExpressionValues: "yes" },
      { subflowRefExtractor: "not-a-fn" },
      { rawParamKeys: [""] },
      { rawParamKeys: "workflowJson" },
      { literalEnumParams: { mode: [] } },
      { literalEnumParams: "bad" },
      { maxOutputItems: 0 },
      { maxOutputItems: 1.5 },
      { description: { name: "test.badhook", version: 1, displayName: "Bad Timeout", defaultTimeoutMs: 0 } },
      { description: { name: "test.badhook", version: 1, displayName: "Neg Timeout", defaultTimeoutMs: -5 } },
    ];
    for (const bad of invalidOverrides) {
      assert.throws(
        () => createFlowEngineSystem({ queue: null, activeRuns: null, history: null, extraNodes: [{ ...baseDef, ...bad }] }),
        (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_INVALID_NODE_DEFINITION"
      );
    }
  });

  it("enforces flowLoader boot validation and all loader failure modes", async () => {
    assert.throws(
      () => createFlowEngineSystem({ queue: null, activeRuns: null, history: null, flowLoader: "not-a-function" }),
      (err) =>
        err instanceof FlowInfrastructureError &&
        err.code === "FLOW_INVALID_FLOW_LOADER" &&
        err.kind === "permanent" &&
        err.statusCode === 500
    );

    const subNode = createTestSubflowNode();

    // Missing flowLoader -> FLOW_LOADER_UNAVAILABLE
    const { engine: noLoaderEngine } = createTestFlowEngine({ flowLoader: null, extraNodes: [subNode] });
    await assert.rejects(
      () => noLoaderEngine.validateFlow({ flow: makeCallerFlow("missing_loader_sub") }),
      (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_LOADER_UNAVAILABLE" && err.statusCode === 500
    );

    // Null return -> FLOW_SUBFLOW_NOT_FOUND
    const emptyLoader = createInMemoryFlowLoader({});
    const { engine: notFoundEngine } = createTestFlowEngine({ flowLoader: emptyLoader, extraNodes: [subNode] });
    await assert.rejects(
      () => notFoundEngine.validateFlow({ flow: makeCallerFlow("does_not_exist") }),
      (err) => err instanceof FlowNotFoundError && err.code === "FLOW_SUBFLOW_NOT_FOUND" && err.statusCode === 404
    );

    // Invalid result shape -> FLOW_LOADER_INVALID_RESULT
    const badResultLoader = createInMemoryFlowLoader({
      missing_flow: { notFlow: true },
      bad_shape: "raw-string",
    });
    const { engine: badResultEngine } = createTestFlowEngine({ flowLoader: badResultLoader, extraNodes: [subNode] });
    for (const id of ["missing_flow", "bad_shape"]) {
      await assert.rejects(
        () => badResultEngine.validateFlow({ flow: makeCallerFlow(id) }),
        (err) =>
          err instanceof FlowInfrastructureError &&
          err.code === "FLOW_LOADER_INVALID_RESULT" &&
          err.kind === "permanent" &&
          err.statusCode === 500
      );
    }

    // Unexpected loader error -> transient FLOW_LOADER_FAILED (503)
    const failingLoader = createInMemoryFlowLoader({});
    failingLoader.setFailure(new Error("ECONNRESET db timeout"));
    const { engine: transientEngine } = createTestFlowEngine({ flowLoader: failingLoader, extraNodes: [subNode] });
    await assert.rejects(
      () => transientEngine.validateFlow({ flow: makeCallerFlow("any_id") }),
      (err) =>
        err instanceof FlowInfrastructureError &&
        err.code === "FLOW_LOADER_FAILED" &&
        err.kind === "transient" &&
        err.statusCode === 503
    );

    // FlowEngineError thrown by loader passes through verbatim
    failingLoader.setFailure(new FlowNotFoundError("Forbidden foreign workflow", { code: "FLOW_SUBFLOW_NOT_FOUND" }));
    await assert.rejects(
      () => transientEngine.validateFlow({ flow: makeCallerFlow("foreign_id") }),
      (err) => err instanceof FlowNotFoundError && err.code === "FLOW_SUBFLOW_NOT_FOUND"
    );
  });

  it("handles 3-level nesting, rejects depth 4, deduplicates diamonds with worst-case depth, detects cycles before depth, and enforces limits", async () => {
    const subNode = createTestSubflowNode();

    // 1. 3-level nesting passes (root=0 -> L1=1 -> L2=2 -> L3=3)
    const loader = createInMemoryFlowLoader({
      l1: { flow: makeCallerFlow("l2"), trust: "user" },
      l2: { flow: makeCallerFlow("l3"), trust: "user" },
      l3: { flow: makeTextFlow("deep-{{ $trigger.msg }}"), trust: "user" },
      l0_to_l1: { flow: makeCallerFlow("l1"), trust: "user" },
    });
    const { engine } = createTestFlowEngine({ flowLoader: loader, extraNodes: [subNode] });

    const deepRun = await engine.runFlow({
      flow: makeCallerFlow("l1"),
      input: { msg: "ok" },
      userId: "u-depth",
    });
    assert.equal(deepRun.status, "completed");
    assert.deepEqual(deepRun.finalOutput, { call_sub: { text: "deep-ok" } });

    // 4-level nesting rejected (root=0 -> l0_to_l1=1 -> l1=2 -> l2=3 -> l3=4)
    await assert.rejects(
      () => engine.validateFlow({ flow: makeCallerFlow("l0_to_l1") }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_DEPTH_EXCEEDED"
    );

    // 2. Diamond A -> B, C -> D loads D ONCE and runs both branches
    const diamondLoader = createInMemoryFlowLoader({
      b: { flow: makeCallerFlow("d"), trust: "user" },
      c: { flow: makeCallerFlow("d"), trust: "user" },
      d: { flow: makeTextFlow("shared-{{ $trigger.v }}"), trust: "user" },
    });
    const { engine: diamondEngine } = createTestFlowEngine({ flowLoader: diamondLoader, extraNodes: [subNode] });
    const diamondFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "call_b", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: "b", input: { v: "B" } } },
        { id: "call_c", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: "c", input: { v: "C" } } },
      ],
      connections: {},
    };
    const diamondRun = await diamondEngine.runFlow({ flow: diamondFlow, userId: "u-diamond" });
    assert.equal(diamondRun.status, "completed");
    assert.equal(diamondLoader.getCallCount("d"), 1);
    assert.deepEqual(diamondRun.finalOutput, {
      call_b: { text: "shared-B" },
      call_c: { text: "shared-C" },
    });

    // Diamond worst-case depth check: D -> E valid at depth 1, but B -> C -> D -> E hits depth 4!
    const deepDiamondLoader = createInMemoryFlowLoader({
      d: { flow: makeCallerFlow("e"), trust: "user" },
      e: { flow: makeTextFlow("leaf-e"), trust: "user" },
      b: { flow: makeCallerFlow("c"), trust: "user" },
      c: { flow: makeCallerFlow("d"), trust: "user" },
    });
    const { engine: deepDiamondEngine } = createTestFlowEngine({ flowLoader: deepDiamondLoader, extraNodes: [subNode] });
    const badDiamondFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "short_path", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: "d" } },
        { id: "long_path", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: "b" } },
      ],
      connections: {},
    };
    await assert.rejects(
      () => deepDiamondEngine.validateFlow({ flow: badDiamondFlow }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_DEPTH_EXCEEDED"
    );
    assert.equal(deepDiamondLoader.getCallCount("d"), 1);

    // 3. Cycles: A -> A, A -> B -> A, A -> B -> C -> A (depth boundary 4 reports FLOW_SUBFLOW_CYCLE, NOT depth!), circular inline
    const cycleLoader = createInMemoryFlowLoader({
      self_a: { flow: makeCallerFlow("self_a"), trust: "user" },
      two_a: { flow: makeCallerFlow("two_b"), trust: "user" },
      two_b: { flow: makeCallerFlow("two_a"), trust: "user" },
      three_a: { flow: makeCallerFlow("three_b"), trust: "user" },
      three_b: { flow: makeCallerFlow("three_c"), trust: "user" },
      three_c: { flow: makeCallerFlow("three_a"), trust: "user" },
    });
    const { engine: cycleEngine } = createTestFlowEngine({ flowLoader: cycleLoader, extraNodes: [subNode] });

    await assert.rejects(
      () => cycleEngine.validateFlow({ flow: makeCallerFlow("self_a"), flowId: "self_a" }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_CYCLE"
    );
    await assert.rejects(
      () => cycleEngine.validateFlow({ flow: makeCallerFlow("two_a") }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_CYCLE"
    );
    await assert.rejects(
      () => cycleEngine.validateFlow({ flow: makeCallerFlow("three_a") }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_CYCLE"
    );

    const circularInline = {
      schemaVersion: 1,
      nodes: [
        {
          id: "n_circ",
          type: "test.subflow",
          typeVersion: 1,
          params: { source: "parameter", workflowJson: null },
        },
      ],
      connections: {},
    };
    circularInline.nodes[0].params.workflowJson = circularInline;
    await assert.rejects(
      () => cycleEngine.validateFlow({ flow: circularInline }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_CYCLE"
    );

    // 4. >20 unique preloaded subflows -> FLOW_SUBFLOW_LIMIT_EXCEEDED (20 passes)
    const manyEntries = {};
    for (let i = 1; i <= 21; i += 1) {
      manyEntries[`s_${i}`] = { flow: makeTextFlow(`v${i}`), trust: "user" };
    }
    const manyLoader = createInMemoryFlowLoader(manyEntries);
    const { engine: manyEngine } = createTestFlowEngine({ flowLoader: manyLoader, extraNodes: [subNode] });

    const twentyFlow = {
      schemaVersion: 1,
      nodes: Array.from({ length: 20 }, (_, i) => ({
        id: `c_${i + 1}`,
        type: "test.subflow",
        typeVersion: 1,
        params: { source: "database", workflowId: `s_${i + 1}` },
      })),
      connections: {},
    };
    const ok20 = await manyEngine.validateFlow({ flow: twentyFlow });
    assert.equal(ok20.valid, true);

    const twentyOneFlow = {
      schemaVersion: 1,
      nodes: Array.from({ length: 21 }, (_, i) => ({
        id: `c_${i + 1}`,
        type: "test.subflow",
        typeVersion: 1,
        params: { source: "database", workflowId: `s_${i + 1}` },
      })),
      connections: {},
    };
    await assert.rejects(
      () => manyEngine.validateFlow({ flow: twentyOneFlow }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_LIMIT_EXCEEDED"
    );

    // 5. >200 unique bundle nodes -> FLOW_BUNDLE_LIMIT_EXCEEDED (200 passes)
    const makeNNodesFlow = (n) => ({
      schemaVersion: 1,
      nodes: Array.from({ length: n }, (_, i) => ({
        id: `n_${i}`,
        type: "core.text",
        typeVersion: 1,
        params: { text: `t${i}` },
      })),
      connections: {},
    });
    const bundleLoader = createInMemoryFlowLoader({
      big_50_a: { flow: makeNNodesFlow(50), trust: "user" },
      big_50_b: { flow: makeNNodesFlow(50), trust: "user" },
      big_50_c: { flow: makeNNodesFlow(50), trust: "user" },
      big_46: { flow: makeNNodesFlow(46), trust: "user" },
      big_47: { flow: makeNNodesFlow(47), trust: "user" },
    });
    const { engine: bundleEngine } = createTestFlowEngine({ flowLoader: bundleLoader, extraNodes: [subNode] });
    const make4CallerRoot = (fourthId) => ({
      schemaVersion: 1,
      nodes: [
        { id: "r1", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: "big_50_a" } },
        { id: "r2", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: "big_50_b" } },
        { id: "r3", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: "big_50_c" } },
        { id: "r4", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: fourthId } },
      ],
      connections: {},
    });
    // 4 + 50 + 50 + 50 + 46 = 200 -> passes
    assert.equal((await bundleEngine.validateFlow({ flow: make4CallerRoot("big_46") })).valid, true);
    // 4 + 50 + 50 + 50 + 47 = 201 -> fails
    await assert.rejects(
      () => bundleEngine.validateFlow({ flow: make4CallerRoot("big_47") }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_BUNDLE_LIMIT_EXCEEDED"
    );

    // 6. Expression-computed workflowId & literalEnumParams rejected statically
    await assert.rejects(
      () => engine.validateFlow({ flow: makeCallerFlow("{{ $trigger.dynamicId }}") }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_ID_EXPRESSION_FORBIDDEN"
    );
    await assert.rejects(
      () =>
        engine.validateFlow({
          flow: makeCallerFlow("l3", { mode: "{{ $trigger.mode }}" }),
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
    );
  });

  it("isolates rawParamKeys expressions inside inline workflowJson and preloads nested saved subflows inside inline children", async () => {
    const loader = createInMemoryFlowLoader({
      saved_inner: { flow: makeTextFlow("inner:{{ $trigger.x }}"), trust: "user" },
    });
    const { engine } = createTestFlowEngine({
      flowLoader: loader,
      extraNodes: [createTestSubflowNode()],
    });

    const inlineChild = {
      schemaVersion: 1,
      nodes: [
        {
          id: "child_a",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments: [{ name: "v", value: "{{ $trigger.val }}" }] },
        },
        {
          id: "child_b",
          type: "core.text",
          typeVersion: 1,
          params: { text: 'from-child:{{ $node["child_a"].json.v }}' },
        },
        {
          id: "child_c",
          type: "test.subflow",
          typeVersion: 1,
          params: {
            source: "database",
            workflowId: "saved_inner",
            input: { x: '{{ $node["child_b"].json.text }}' },
          },
        },
      ],
      connections: {
        child_a: { main: [[{ node: "child_b", type: "main", index: 0 }]] },
        child_b: { main: [[{ node: "child_c", type: "main", index: 0 }]] },
      },
    };

    // Parent has parent_secret in $json; inline child only receives { val: "42" } and references child_a (unknown in parent)
    const parentFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "p_prep",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments: [{ name: "parent_secret", value: "DO_NOT_LEAK" }] },
        },
        {
          id: "p_call",
          type: "test.subflow",
          typeVersion: 1,
          params: {
            source: "parameter",
            workflowJson: inlineChild,
            input: { val: "42" },
          },
        },
      ],
      connections: {
        p_prep: { main: [[{ node: "p_call", type: "main", index: 0 }]] },
      },
    };

    const res = await engine.runFlow({ flow: parentFlow, userId: "u-inline" });
    assert.equal(res.status, "completed");
    assert.deepEqual(res.finalOutput, { p_call: { text: "inner:from-child:42" } });
    assert.equal(loader.getCallCount("saved_inner"), 1);

    // Inline child trying to read parent's $json.parent_secret fails in child scope (no leakage)
    const leakingInline = {
      schemaVersion: 1,
      nodes: [{ id: "c_leak", type: "core.text", typeVersion: 1, params: { text: "{{ $json.parent_secret }}" } }],
      connections: {},
    };
    const leakParent = {
      schemaVersion: 1,
      nodes: [
        {
          id: "p_prep",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments: [{ name: "parent_secret", value: "DO_NOT_LEAK" }] },
        },
        {
          id: "p_call",
          type: "test.subflow",
          typeVersion: 1,
          params: { source: "parameter", workflowJson: leakingInline, input: { clean: "yes" } },
        },
      ],
      connections: {
        p_prep: { main: [[{ node: "p_call", type: "main", index: 0 }]] },
      },
    };
    const leakRun = await engine.runFlow({ flow: leakParent, userId: "u-inline" });
    assert.equal(leakRun.status, "failed");
    assert.equal(leakRun.errorSummary.code, "FLOW_SUBFLOW_FAILED");
    assert.equal(leakRun.errorSummary.nodeId, "p_call");
  });

  it("allows saved and inline subflows to use all registered nodes directly while scrubbing child nodeId on dynamic validation failures", async () => {
    const customOpFlow = {
      schemaVersion: 1,
      nodes: [{ id: "sys_n", type: "sys.secret_op", typeVersion: 1, params: { tag: "direct-ok" } }],
      connections: {},
    };
    const loader = createInMemoryFlowLoader({
      saved_sub: { flow: customOpFlow },
      nested_sub: { flow: makeCallerFlow("saved_sub") },
    });
    const { engine } = createTestFlowEngine({
      flowLoader: loader,
      extraNodes: [createTestSubflowNode(), createSecretSystemNode()],
    });

    // 1. Saved subflow with custom/workspace nodes runs directly without allowSystemNodes
    const res = await engine.runFlow({
      flow: makeCallerFlow("saved_sub"),
      userId: "u-direct",
    });
    assert.equal(res.status, "completed");
    assert.deepEqual(res.finalOutput, { call_sub: { secret: "direct-ok" } });

    // 2. Nested saved subflow runs directly
    const nestedRes = await engine.runFlow({
      flow: makeCallerFlow("nested_sub"),
      userId: "u-direct",
    });
    assert.equal(nestedRes.status, "completed");
    assert.deepEqual(nestedRes.finalOutput, { call_sub: { secret: "direct-ok" } });

    // 3. Inline subflow runs directly
    const inlineRes = await engine.runFlow({
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "call_inline",
            type: "test.subflow",
            typeVersion: 1,
            params: { source: "parameter", workflowJson: customOpFlow },
          },
        ],
        connections: {},
      },
      userId: "u-direct",
    });
    assert.equal(inlineRes.status, "completed");
    assert.deepEqual(inlineRes.finalOutput, { call_inline: { secret: "direct-ok" } });

    // 4. Runtime-constructed invalid workflowJson fails cleanly with caller nodeId (zero child nodeId leak)
    const invalidChildFlow = {
      schemaVersion: 1,
      nodes: [{ id: "secret_bad_child_node", type: "unknown.node", typeVersion: 1, params: {} }],
      connections: {},
    };
    const { engine: dynamicEngine } = createTestFlowEngine({
      extraNodes: [
        {
          description: {
            name: "test.dynamic_inline",
            version: 1,
            layer: "base",
            displayName: "Dynamic Inline Runner",
            category: "core",
            summary: "Invokes ctx.subflow.run with runtime JSON string.",
            capabilities: [],
            inputs: [],
            outputs: [{ key: "main", type: "main", displayName: "Out" }],
            properties: [],
          },
          subflowRefExtractor: () => [],
          paramsSchema: z.object({}).strict(),
          async execute(ctx) {
            const items = await ctx.subflow.run({ workflowJson: JSON.stringify(invalidChildFlow), input: {} });
            return { kind: "output", outputs: [items] };
          },
        },
      ],
    });
    const dynRun = await dynamicEngine.runFlow({
      userId: "u-dyn",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "parent_dyn",
            type: "test.dynamic_inline",
            typeVersion: 1,
            params: {},
          },
        ],
        connections: {},
      },
    });
    assert.equal(dynRun.status, "failed");
    assert.equal(dynRun.errorSummary.code, "FLOW_UNKNOWN_NODE_TYPE");
    assert.equal(dynRun.errorSummary.nodeId, "parent_dyn");
    assert.equal(dynRun.errorSummary.message.includes("secret_bad_child_node"), false);
  });

  it("supports multi-item initialItems forwarding, universal 0-item skip, maxOutputItems, and automatic n8n last-executed-terminal-node return", async () => {
    // 1. Multi-item initialItems forwarding: 3 items into child linear flow returns all 3 transformed items
    const linearChild = {
      schemaVersion: 1,
      nodes: [
        {
          id: "c1",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments: [{ name: "doubled", value: "{{ $json.n }}x2" }] },
        },
        {
          id: "c2",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments: [{ name: "final", value: "item-{{ $json.doubled }}" }] },
        },
      ],
      connections: {
        c1: { main: [[{ node: "c2", type: "main", index: 0 }]] },
      },
    };

    // 2. Branching child with core.if (true vs false terminal node!)
    const branchingChild = {
      schemaVersion: 1,
      nodes: [
        {
          id: "check",
          type: "core.if",
          typeVersion: 1,
          params: {
            conditions: [{ leftValue: "{{ $trigger.flag }}", operator: "equals", rightValue: "yes" }],
          },
        },
        { id: "true_end", type: "core.text", typeVersion: 1, params: { text: "took-true" } },
        { id: "false_end", type: "core.text", typeVersion: 1, params: { text: "took-false" } },
      ],
      connections: {
        check: {
          main: [
            [{ node: "true_end", type: "main", index: 0 }],
            [{ node: "false_end", type: "main", index: 0 }],
          ],
        },
      },
    };

    // 3. All terminal nodes skipped child (core.filter drops all items before terminal node)
    const allSkippedChild = {
      schemaVersion: 1,
      nodes: [
        {
          id: "drop_all",
          type: "core.filter",
          typeVersion: 1,
          params: {
            conditions: [{ leftValue: "{{ $json.keep }}", operator: "equals", rightValue: "never" }],
          },
        },
        { id: "never_runs", type: "core.text", typeVersion: 1, params: { text: "unreachable" } },
      ],
      connections: {
        drop_all: { main: [[{ node: "never_runs", type: "main", index: 0 }]] },
      },
    };

    // 4. High cardinality child (emits 60 items; capped by maxOutputItems: 50)
    const emit60Child = {
      schemaVersion: 1,
      nodes: [{ id: "many", type: "test.emit_many", typeVersion: 1, params: { count: 60 } }],
      connections: {},
    };
    const emit20Child = {
      schemaVersion: 1,
      nodes: [{ id: "many", type: "test.emit_many", typeVersion: 1, params: { count: 20 } }],
      connections: {},
    };

    let subflowExecCount = 0;
    const loader = createInMemoryFlowLoader({
      linear_child: { flow: linearChild, trust: "user" },
      branching_child: { flow: branchingChild, trust: "user" },
      all_skipped_child: { flow: allSkippedChild, trust: "user" },
      emit_60: { flow: emit60Child, trust: "user" },
      emit_20: { flow: emit20Child, trust: "user" },
    });

    const { engine } = createTestFlowEngine({
      flowLoader: loader,
      extraNodes: [
        createTestSubflowNode({
          maxOutputItems: 50,
          onExecute() {
            subflowExecCount += 1;
          },
        }),
        createEmitManyNode(),
      ],
    });

    // Multi-item forwarding
    const multiFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
        {
          id: "sub",
          type: "test.subflow",
          typeVersion: 1,
          params: { source: "database", workflowId: "linear_child", mode: "once", forwardAllItems: true },
        },
      ],
      connections: {
        split: { main: [[{ node: "sub", type: "main", index: 0 }]] },
      },
    };
    const multiRes = await engine.runFlow({
      flow: multiFlow,
      input: { items: [{ n: "1" }, { n: "2" }, { n: "3" }] },
      userId: "u-multi",
    });
    assert.equal(multiRes.status, "completed");
    assert.deepEqual(multiRes.finalOutput.sub, [
      { final: "item-1x2" },
      { final: "item-2x2" },
      { final: "item-3x2" },
    ]);

    // Branching true vs false returns whichever terminal branch ran
    const branchTrue = await engine.runFlow({
      flow: makeCallerFlow("branching_child"),
      input: { flag: "yes" },
      userId: "u-branch",
    });
    assert.equal(branchTrue.status, "completed");
    assert.deepEqual(branchTrue.finalOutput, { call_sub: { text: "took-true" } });

    const branchFalse = await engine.runFlow({
      flow: makeCallerFlow("branching_child"),
      input: { flag: "no" },
      userId: "u-branch",
    });
    assert.equal(branchFalse.status, "completed");
    assert.deepEqual(branchFalse.finalOutput, { call_sub: { text: "took-false" } });

    // All terminal nodes skipped -> returns [] -> parent downstream skipped (or alwaysOutputData emits {})
    const skippedParent = {
      schemaVersion: 1,
      nodes: [
        { id: "call_empty", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: "all_skipped_child" } },
        { id: "after_empty", type: "core.text", typeVersion: 1, params: { text: "should-skip" } },
      ],
      connections: {
        call_empty: { main: [[{ node: "after_empty", type: "main", index: 0 }]] },
      },
    };
    const skippedRes = await engine.runFlow({ flow: skippedParent, input: { keep: "nope" }, userId: "u-skip" });
    assert.equal(skippedRes.status, "completed");
    assert.equal(skippedRes.nodeSummaries.after_empty.status, "skipped");
    assert.deepEqual(skippedRes.finalOutput, {});

    // Universal 0-item guard: upstream core.filter drops all items -> subflow NOT executed, no expression errors
    subflowExecCount = 0;
    const emptyUpstreamFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "f",
          type: "core.filter",
          typeVersion: 1,
          params: { conditions: [{ leftValue: "{{ $json.keep }}", operator: "equals", rightValue: "yes" }] },
        },
        {
          id: "call_sub",
          type: "test.subflow",
          typeVersion: 1,
          alwaysOutputData: true,
          params: { source: "database", workflowId: "branching_child", input: { flag: "{{ $json.missing_field }}" } },
        },
      ],
      connections: {
        f: { main: [[{ node: "call_sub", type: "main", index: 0 }]] },
      },
    };
    const emptyUpRes = await engine.runFlow({ flow: emptyUpstreamFlow, input: { keep: "no" }, userId: "u-empty" });
    assert.equal(emptyUpRes.status, "completed");
    assert.equal(subflowExecCount, 0);
    // Strict n8n empty propagation: upstream 0-item emitter skips downstream call_sub without invoking child
    const directZeroFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "z", type: "test.emit_many", typeVersion: 1, params: { count: 0 } },
        {
          id: "call_sub",
          type: "test.subflow",
          typeVersion: 1,
          alwaysOutputData: true,
          params: { source: "database", workflowId: "branching_child", input: { flag: "{{ $json.missing_field }}" } },
        },
      ],
      connections: {
        z: { main: [[{ node: "call_sub", type: "main", index: 0 }]] },
      },
    };
    const directZeroRes = await engine.runFlow({ flow: directZeroFlow, userId: "u-empty" });
    assert.equal(directZeroRes.status, "completed");
    assert.equal(subflowExecCount, 0);
    assert.equal(directZeroRes.nodeSummaries.call_sub.status, "skipped");
    assert.deepEqual(directZeroRes.finalOutput, {});

    // When call_sub itself runs and its child returns 0 items, alwaysOutputData: true emits {}
    const emptyChildAlwaysRes = await engine.runFlow({
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "call_sub",
            type: "test.subflow",
            typeVersion: 1,
            alwaysOutputData: true,
            params: {
              source: "parameter",
              workflowJson: {
                schemaVersion: 1,
                nodes: [{ id: "z_child", type: "test.emit_many", typeVersion: 1, params: { count: 0 } }],
                connections: {},
              },
            },
          },
        ],
        connections: {},
      },
      userId: "u-empty",
    });
    assert.equal(emptyChildAlwaysRes.status, "completed");
    assert.deepEqual(emptyChildAlwaysRes.finalOutput, { call_sub: {} });

    // Disabled terminal node with non-empty passthrough returns its items
    const disabledTerminalChild = {
      schemaVersion: 1,
      nodes: [
        { id: "c_start", type: "core.text", typeVersion: 1, params: { text: "from-start" } },
        { id: "c_disabled_end", type: "core.text", typeVersion: 1, disabled: true, params: { text: "ignored" } },
      ],
      connections: {
        c_start: { main: [[{ node: "c_disabled_end", type: "main", index: 0 }]] },
      },
    };
    const disabledRes = await engine.runFlow({
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "call_disabled",
            type: "test.subflow",
            typeVersion: 1,
            params: { source: "parameter", workflowJson: disabledTerminalChild },
          },
        ],
        connections: {},
      },
      userId: "u-disabled",
    });
    assert.equal(disabledRes.status, "completed");
    assert.deepEqual(disabledRes.finalOutput, { call_disabled: { text: "from-start" } });

    // maxOutputItems enforced on single invocation (60 > 50)
    const capSingleRes = await engine.runFlow({ flow: makeCallerFlow("emit_60"), userId: "u-cap" });
    assert.equal(capSingleRes.status, "failed");
    assert.equal(capSingleRes.errorSummary.code, "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED");

    // maxOutputItems enforced across mode: "each" (3 items * 20 = 60 > 50)
    const capEachFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "gen", type: "test.emit_many", typeVersion: 1, params: { count: 3 } },
        { id: "sub", type: "test.subflow", typeVersion: 1, params: { source: "database", workflowId: "emit_20", mode: "each" } },
      ],
      connections: {
        gen: { main: [[{ node: "sub", type: "main", index: 0 }]] },
      },
    };
    const capEachRes = await engine.runFlow({ flow: capEachFlow, userId: "u-cap" });
    assert.equal(capEachRes.status, "failed");
    assert.equal(capEachRes.errorSummary.code, "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED");
  });

  it("enforces shared 200-step execution budget (unrecoverable), monotonic per-item deadline, and recoverable child timeout vs unrecoverable parent timeout", async () => {
    const clock = createFakeClock();
    const observedTimeouts = [];

    // 5-node child; 45 items * 5 = 225 steps > 200 budget
    const fiveStepChild = {
      schemaVersion: 1,
      nodes: [
        { id: "s1", type: "core.text", typeVersion: 1, params: { text: "1" } },
        { id: "s2", type: "core.text", typeVersion: 1, params: { text: "2" } },
        { id: "s3", type: "core.text", typeVersion: 1, params: { text: "3" } },
        { id: "s4", type: "core.text", typeVersion: 1, params: { text: "4" } },
        { id: "s5", type: "core.text", typeVersion: 1, params: { text: "5" } },
      ],
      connections: {
        s1: { main: [[{ node: "s2", type: "main", index: 0 }]] },
        s2: { main: [[{ node: "s3", type: "main", index: 0 }]] },
        s3: { main: [[{ node: "s4", type: "main", index: 0 }]] },
        s4: { main: [[{ node: "s5", type: "main", index: 0 }]] },
      },
    };

    // Child advancing clock by 600ms
    const clockStepChild = {
      schemaVersion: 1,
      nodes: [{ id: "tick", type: "test.clock_step", typeVersion: 1, params: { advanceMs: 600, label: "t" } }],
      connections: {},
    };

    // Child with short 1s timeoutSeconds that advances 1500ms before node 2
    const shortTimeoutChild = {
      schemaVersion: 1,
      settings: { timeoutSeconds: 1 },
      nodes: [
        { id: "c_slow", type: "test.clock_step", typeVersion: 1, params: { advanceMs: 1500, label: "slow" } },
        { id: "c_after", type: "core.text", typeVersion: 1, params: { text: "never" } },
      ],
      connections: {
        c_slow: { main: [[{ node: "c_after", type: "main", index: 0 }]] },
      },
    };

    // Child with long 60s timeoutSeconds that advances 1500ms (exceeding parent 1s timeout)
    const longTimeoutChild = {
      schemaVersion: 1,
      settings: { timeoutSeconds: 60 },
      nodes: [
        { id: "c_slow", type: "test.clock_step", typeVersion: 1, params: { advanceMs: 1500, label: "slow" } },
        { id: "c_after", type: "core.text", typeVersion: 1, params: { text: "never" } },
      ],
      connections: {
        c_slow: { main: [[{ node: "c_after", type: "main", index: 0 }]] },
      },
    };

    const loader = createInMemoryFlowLoader({
      five_steps: { flow: fiveStepChild, trust: "user" },
      clock_step_child: { flow: clockStepChild, trust: "user" },
      short_timeout_child: { flow: shortTimeoutChild, trust: "user" },
      long_timeout_child: { flow: longTimeoutChild, trust: "user" },
    });

    const { engine } = createTestFlowEngine({
      clock,
      flowLoader: loader,
      extraNodes: [
        createTestSubflowNode({
          onExecute(ctx) {
            observedTimeouts.push(ctx.timeoutMs);
          },
        }),
        createEmitManyNode(),
        createClockStepNode(clock),
      ],
    });

    // 1. Shared 200-step budget fails with FLOW_EXECUTION_BUDGET_EXCEEDED even when onError: continueRegularOutput
    const budgetFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "gen", type: "test.emit_many", typeVersion: 1, params: { count: 45 } },
        {
          id: "sub",
          type: "test.subflow",
          typeVersion: 1,
          onError: "continueRegularOutput",
          params: { source: "database", workflowId: "five_steps", mode: "each" },
        },
      ],
      connections: {
        gen: { main: [[{ node: "sub", type: "main", index: 0 }]] },
      },
    };
    const budgetRes = await engine.runFlow({ flow: budgetFlow, userId: "u-budget" });
    assert.equal(budgetRes.status, "failed");
    assert.equal(budgetRes.errorSummary.code, "FLOW_EXECUTION_BUDGET_EXCEEDED");
    assert.equal(budgetRes.errorSummary.nodeId, "sub");

    // 2. Monotonic deadline across mode: "each" (timeoutMs: 1000ms, each item advances 600ms -> item 0 sees 1000, item 1 sees 400, item 2 times out!)
    observedTimeouts.length = 0;
    const monotonicFlow = {
      schemaVersion: 1,
      settings: { timeoutSeconds: 60 },
      nodes: [
        { id: "gen", type: "test.emit_many", typeVersion: 1, params: { count: 3 } },
        {
          id: "sub",
          type: "test.subflow",
          typeVersion: 1,
          params: { source: "database", workflowId: "clock_step_child", mode: "each", timeoutMs: 1000 },
        },
      ],
      connections: {
        gen: { main: [[{ node: "sub", type: "main", index: 0 }]] },
      },
    };
    const monoRes = await engine.runFlow({ flow: monotonicFlow, userId: "u-mono" });
    assert.equal(monoRes.status, "failed");
    assert.equal(monoRes.errorSummary.code, "FLOW_NODE_TIMEOUT");
    assert.deepEqual(observedTimeouts, [1000, 400]);

    // 3. Child shorter settings.timeoutSeconds (1s vs parent 60s) -> recoverable by parent onError!
    const recoverableChildTimeoutFlow = {
      schemaVersion: 1,
      settings: { timeoutSeconds: 60 },
      nodes: [
        {
          id: "call_short",
          type: "test.subflow",
          typeVersion: 1,
          onError: "continueRegularOutput",
          params: { source: "database", workflowId: "short_timeout_child" },
        },
      ],
      connections: {},
    };
    const recRes = await engine.runFlow({ flow: recoverableChildTimeoutFlow, userId: "u-timeout" });
    assert.equal(recRes.status, "completed");
    assert.equal(recRes.finalOutput.call_short.error.code, "FLOW_SUBFLOW_FAILED");
    assert.equal(recRes.finalOutput.call_short.error.kind, "transient");
    assert.equal(recRes.finalOutput.call_short.error.nodeId, "call_short");

    // 4. Parent run timeout (1s vs child 60s) -> FLOW_RUN_TIMEOUT unrecoverable even with onError: continueRegularOutput!
    const unrecoverableParentTimeoutFlow = {
      schemaVersion: 1,
      settings: { timeoutSeconds: 1 },
      nodes: [
        {
          id: "call_long",
          type: "test.subflow",
          typeVersion: 1,
          onError: "continueRegularOutput",
          params: { source: "database", workflowId: "long_timeout_child" },
        },
      ],
      connections: {},
    };
    const unrecRes = await engine.runFlow({ flow: unrecoverableParentTimeoutFlow, userId: "u-timeout" });
    assert.equal(unrecRes.status, "failed");
    assert.equal(unrecRes.errorSummary.code, "FLOW_RUN_TIMEOUT");
    assert.equal(unrecRes.errorSummary.nodeId, "call_long");
  });

  it("pins preloadedSubflows into BullMQ snapshot for DB-free worker, hides child nodes from flow_runs, and scrubs childNodeId", async () => {
    const loader = createInMemoryFlowLoader({
      pinned_sub: { flow: makeTextFlow("version-1-{{ $trigger.who }}", "secret_child_leaf"), trust: "user" },
      user_fail_sub: {
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "secret_user_step_99",
              type: "test.throw_err",
              typeVersion: 1,
              params: { message: 'Node "secret_user_step_99" failed due to bad value' },
            },
          ],
          connections: {},
        },
        trust: "user",
      },
      platform_fail_sub: {
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "secret_plat_step_42",
              type: "test.throw_err",
              typeVersion: 1,
              params: { message: 'Internal API secret leak at "secret_plat_step_42"' },
            },
          ],
          connections: {},
        },
        trust: "platform",
      },
      platform_stop_sub: {
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "secret_stop_node_7",
              type: "core.stop_and_error",
              typeVersion: 1,
              params: { errorType: "errorMessage", errorMessage: "Explicit validation message for caller" },
            },
          ],
          connections: {},
        },
        trust: "platform",
      },
    });

    const { engine, queue } = createTestFlowEngine({
      flowLoader: loader,
      extraNodes: [createTestSubflowNode(), createThrowingNode()],
    });

    // 1. Plain flow without subflows leaves BullMQ envelope without preloadedSubflows key
    await engine.addJob({ userId: "u-pin", flow: makeTextFlow("plain") });
    const plainJob = queue.getEnqueuedJobs()[0];
    assert.equal("preloadedSubflows" in plainJob, false);

    // 2. Enqueue flow referencing pinned_sub -> loads ONCE
    const pinnedJobRes = await engine.addJob({
      userId: "u-pin",
      input: { who: "world" },
      flow: makeCallerFlow("pinned_sub", { nodeId: "parent_call" }),
    });
    assert.equal(loader.getCallCount("pinned_sub"), 1);
    const totalCallsAfterEnqueue = loader.getTotalCalls();

    // Mutate AND delete pinned_sub in backing loader BEFORE worker drains
    loader.set("pinned_sub", { flow: makeTextFlow("version-2-mutated"), trust: "user" });
    loader.delete("pinned_sub");

    // Start DB-free worker and drain
    const worker = await engine.consumeJobs();
    try {
      await queue.drain();

      // ZERO flowLoader calls during worker drain!
      assert.equal(loader.getTotalCalls(), totalCallsAfterEnqueue);

      const run = await engine.getRun({ userId: "u-pin", runId: pinnedJobRes.runId });
      assert.equal(run.status, "completed");
      assert.deepEqual(run.finalOutput, { parent_call: { text: "version-1-world" } });
      // flow_runs.node_summaries has ONLY parent node IDs (zero child leakage!)
      assert.deepEqual(Object.keys(run.nodeSummaries), ["parent_call"]);
    } finally {
      await worker.stop();
    }

    // 3. Error sanitization: user child nodeId scrubbed from errorSummary & message, logged to Pino
    const loggedWarnings = [];
    const origWarn = baseLogger.warn;
    baseLogger.warn = function (obj, msg) {
      loggedWarnings.push({ obj, msg });
      return origWarn.call(this, obj, msg);
    };

    try {
      const userFailRun = await engine.runFlow({
        flow: makeCallerFlow("user_fail_sub", { nodeId: "parent_u" }),
        userId: "u-err",
      });
      assert.equal(userFailRun.status, "failed");
      assert.equal(userFailRun.errorSummary.code, "FLOW_SUBFLOW_FAILED");
      assert.equal(userFailRun.errorSummary.nodeId, "parent_u");
      assert.equal(userFailRun.errorSummary.message.includes("secret_user_step_99"), false);
      assert.equal(userFailRun.errorSummary.message.includes("bad value"), true);

      const subflowLog = loggedWarnings.find(
        (entry) => typeof entry.msg === "string" && entry.msg.includes("FLOW_SUBFLOW_EXECUTION_FAILED")
      );
      assert.ok(subflowLog);
      assert.equal(subflowLog.obj.childNodeId, "secret_user_step_99");
      assert.equal(subflowLog.obj.parentNodeId, "parent_u");

      // 4. Uniform subflow error propagation: child nodeId scrubbed; explicit core.stop_and_error message preserved
      const platFailRun = await engine.runFlow({
        flow: makeCallerFlow("platform_fail_sub", { nodeId: "parent_p1" }),
        userId: "u-err",
      });
      assert.equal(platFailRun.status, "failed");
      assert.equal(platFailRun.errorSummary.code, "FLOW_SUBFLOW_FAILED");
      assert.equal(platFailRun.errorSummary.nodeId, "parent_p1");
      assert.equal(platFailRun.errorSummary.message.includes("secret_plat_step_42"), false);
      assert.equal(platFailRun.errorSummary.message.startsWith('Subflow "platform_fail_sub" failed:'), true);

      const platStopRun = await engine.runFlow({
        flow: makeCallerFlow("platform_stop_sub", { nodeId: "parent_p2" }),
        userId: "u-err",
      });
      assert.equal(platStopRun.status, "failed");
      assert.equal(platStopRun.errorSummary.code, "FLOW_SUBFLOW_FAILED");
      assert.equal(platStopRun.errorSummary.nodeId, "parent_p2");
      assert.equal(platStopRun.errorSummary.message.includes("secret_stop_node_7"), false);
      assert.equal(platStopRun.errorSummary.message.includes("Explicit validation message for caller"), true);
    } finally {
      baseLogger.warn = origWarn;
    }

    // 5. DB-free worker verification rejects tampered preloadedSubflows without calling flowLoader
    loader.resetCalls();
    await assert.rejects(
      () =>
        engine.runFlow({
          flow: makeCallerFlow("pinned_sub"),
          preloadedSubflows: { byId: {} },
          userId: "u-tamper",
        }),
      (err) => err instanceof FlowNotFoundError && err.code === "FLOW_SUBFLOW_NOT_FOUND"
    );
    assert.equal(loader.getTotalCalls(), 0);

    await assert.rejects(
      () =>
        engine.runFlow({
          flow: makeCallerFlow("pinned_sub"),
          preloadedSubflows: { byId: JSON.parse('{"__proto__": {"flow": {}}}') },
          userId: "u-tamper",
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SCHEMA_INVALID"
    );
    assert.equal(loader.getTotalCalls(), 0);
  });

  it("short-circuits 0-item skipped subflow roots before stepBudget and FLOW_NODE_COMPLETED while preserving alwaysOutputData", async () => {
    let executedCount = 0;
    const probeNode = {
      description: { name: "test.root_probe", version: 1, displayName: "Root Probe" },
      paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
      async execute() {
        executedCount += 1;
        return { outputs: [[{ json: { ran: true } }]] };
      },
    };
    const emptyCallerNode = {
      description: { name: "test.call_empty_sub", version: 1, displayName: "Call Empty Sub" },
      rawParamKeys: ["workflowJson"],
      paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
      subflowRefExtractor: () => [],
      async execute(ctx) {
        const items = await ctx.subflow.run({
          workflowJson: ctx.params.workflowJson,
          items: [],
        });
        return { outputs: [[{ json: { outCount: items.length } }]] };
      },
    };

    const child50Roots = {
      schemaVersion: 1,
      nodes: Array.from({ length: 50 }, (_, i) => ({
        id: `r_${i}`,
        type: "test.root_probe",
        typeVersion: 1,
        params: { x: "{{ $json.missing }}" },
      })),
      connections: {},
    };
    const childAlways = {
      schemaVersion: 1,
      nodes: [{ id: "r_always", type: "test.root_probe", typeVersion: 1, alwaysOutputData: true, params: {} }],
      connections: {},
    };

    const { engine } = createTestFlowEngine({ extraNodes: [probeNode, emptyCallerNode] });
    const completedLogs = [];
    const origInfo = baseLogger.info;
    baseLogger.info = function captureInfo(obj, msg, ...rest) {
      if (typeof msg === "string" && msg.includes("FLOW_NODE_COMPLETED") && obj?.nodeId?.startsWith("r_")) {
        completedLogs.push(obj.nodeId);
      }
      return origInfo.call(this, obj, msg, ...rest);
    };

    try {
      // 5 calls x 50 skipped roots = 250 (> MAX_RUN_NODE_EXECUTIONS = 200): must NOT consume stepBudget or log
      const parentNodes = Array.from({ length: 5 }, (_, i) => ({
        id: `c_${i}`,
        type: "test.call_empty_sub",
        typeVersion: 1,
        params: { workflowJson: child50Roots },
      }));
      const res = await engine.runFlow({
        userId: "u-skip-root",
        flow: { schemaVersion: 1, nodes: parentNodes, connections: {} },
      });
      assert.equal(res.status, "completed");
      assert.equal(executedCount, 0);
      assert.deepEqual(completedLogs, []);

      // alwaysOutputData: true on a 0-item root still executes normally and emits {}
      const alwaysRes = await engine.runFlow({
        userId: "u-skip-root",
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "c_a", type: "test.call_empty_sub", typeVersion: 1, params: { workflowJson: childAlways } }],
          connections: {},
        },
      });
      assert.equal(alwaysRes.status, "completed");
      assert.equal(alwaysRes.finalOutput.c_a.outCount, 1);
      assert.deepEqual(completedLogs, ["r_always"]);
    } finally {
      baseLogger.info = origInfo;
    }
  });
});
