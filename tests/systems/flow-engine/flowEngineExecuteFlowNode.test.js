/**
 * System 7 (`flow-engine`) — `core.execute_flow@1` Public Base Node & End-to-End Composition Tests (ADR-0023 / Rule R20).
 *
 * Strictly public-seam: imports ONLY `#flow-engine/tools`, `#shared`, `node:*`, and `tests/helpers/*`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FlowExecutionError,
  FlowValidationError,
} from "#flow-engine/tools";
import { z } from "#shared";
import {
  createFakeClock,
  createInMemoryFlowLoader,
  createTestFlowEngine,
} from "../../helpers/flowEngineFakes.js";

function createEmitCountNode() {
  return {
    description: {
      name: "test.emit_count",
      version: 1,
      visibility: "public",
      layer: "base",
      displayName: "Emit Count",
      category: "core",
      summary: "Emits N items based on count param.",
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
      visibility: "public",
      layer: "base",
      displayName: "Clock Step",
      category: "core",
      summary: "Advances fake clock.",
      capabilities: [],
      inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
      outputs: [{ key: "main", type: "main", displayName: "Output" }],
      properties: [],
    },
    paramsSchema: z.object({ advanceMs: z.number().int().min(0).default(0) }).strict(),
    async execute(ctx) {
      if (ctx.params.advanceMs > 0) {
        clock.advanceBy(ctx.params.advanceMs);
      }
      return { kind: "output", outputs: [[{ json: { ok: true } }]] };
    },
  };
}

function makeTextSubflow(text = "ok", nodeId = "sub_leaf") {
  return {
    schemaVersion: 1,
    nodes: [{ id: nodeId, type: "core.text", typeVersion: 1, params: { text } }],
    connections: {},
  };
}

describe("System 7: Flow Engine — core.execute_flow@1 Public Base Node (ADR-0023 / Ticket #67)", () => {
  it("exposes exact n8n Execute Sub-workflow catalog metadata in public listNodeTypes()", async () => {
    const { engine } = createTestFlowEngine();
    const types = await engine.listNodeTypes();
    const execNode = types.find((n) => n.name === "core.execute_flow");

    assert.ok(execNode, "core.execute_flow must be exposed in public listNodeTypes()");
    assert.equal(execNode.version, 1);
    assert.equal(execNode.layer, "base");
    assert.equal(execNode.category, "core");
    assert.equal(execNode.displayName, "Execute Sub-workflow");
    assert.equal(execNode.defaultTimeoutMs, undefined);
    assert.deepEqual(execNode.outputs, [{ key: "main", type: "main", displayName: "Output" }]);
    assert.deepEqual(
      execNode.properties.map((p) => p.key),
      ["source", "workflowId", "workflowJson", "mode", "workflowInputs"]
    );

    const byKey = Object.fromEntries(execNode.properties.map((p) => [p.key, p]));
    assert.equal(byKey.source.supportsExpressions, false);
    assert.equal(byKey.source.default, "database");
    assert.equal(byKey.workflowId.supportsExpressions, false);
    assert.equal(byKey.workflowJson.supportsExpressions, false);
    assert.equal(byKey.mode.supportsExpressions, false);
    assert.equal(byKey.mode.default, "once");
    assert.equal(byKey.workflowInputs.supportsExpressions, true);
  });

  it("enforces strict static validation for workflowId, workflowJson, source, mode, byte cap, prototype keys, and unknown params", async () => {
    const loader = createInMemoryFlowLoader({
      valid_sub: { flow: makeTextSubflow("hi"), trust: "user" },
    });
    const { engine } = createTestFlowEngine({ flowLoader: loader });

    const wrap = (params) => ({
      schemaVersion: 1,
      nodes: [{ id: "exec_1", type: "core.execute_flow", typeVersion: 1, params }],
      connections: {},
    });

    // 1. Expression in workflowId -> FLOW_SUBFLOW_ID_EXPRESSION_FORBIDDEN
    await assert.rejects(
      () => engine.validateFlow({ flow: wrap({ source: "database", workflowId: "{{ $trigger.id }}" }) }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_ID_EXPRESSION_FORBIDDEN"
    );

    // 2. Missing / blank workflowId on source: "database" -> FLOW_NODE_PARAMS_INVALID
    for (const badParams of [
      { source: "database" },
      { source: "database", workflowId: "   " },
      { source: "database", workflowId: "constructor" },
      { source: "database", workflowId: "a".repeat(129) },
    ]) {
      await assert.rejects(
        () => engine.validateFlow({ flow: wrap(badParams) }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
      );
    }

    // 3. Missing workflowJson on source: "parameter" -> FLOW_NODE_PARAMS_INVALID
    await assert.rejects(
      () => engine.validateFlow({ flow: wrap({ source: "parameter" }) }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
    );

    // 4. Mismatched workflowId + workflowJson -> FLOW_NODE_PARAMS_INVALID
    await assert.rejects(
      () =>
        engine.validateFlow({
          flow: wrap({ source: "database", workflowId: "valid_sub", workflowJson: makeTextSubflow("x") }),
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
    );
    await assert.rejects(
      () =>
        engine.validateFlow({
          flow: wrap({ source: "parameter", workflowId: "valid_sub", workflowJson: makeTextSubflow("x") }),
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
    );

    // 5. Expression or invalid mode / source -> FLOW_NODE_PARAMS_INVALID
    for (const badParams of [
      { source: "database", workflowId: "valid_sub", mode: "{{ $trigger.m }}" },
      { source: "database", workflowId: "valid_sub", mode: "parallel" },
      { source: "url", workflowId: "valid_sub" },
      { source: "{{ $trigger.src }}", workflowId: "valid_sub" },
    ]) {
      await assert.rejects(
        () => engine.validateFlow({ flow: wrap(badParams) }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
      );
    }

    // 6. Oversized workflowJson string > 256 KB -> FLOW_NODE_PARAMS_INVALID
    const hugeJson = JSON.stringify(makeTextSubflow("x".repeat(260 * 1024)));
    await assert.rejects(
      () => engine.validateFlow({ flow: wrap({ source: "parameter", workflowJson: hugeJson }) }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
    );

    // 7. Malformed / array workflowJson -> FLOW_NODE_PARAMS_INVALID
    for (const badJson of ["{not-json", "[1,2,3]", 42]) {
      await assert.rejects(
        () => engine.validateFlow({ flow: wrap({ source: "parameter", workflowJson: badJson }) }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
      );
    }

    // 8. Prototype keys in workflowInputs (top-level & nested) & workflowJson (object & JSON string)
    const protoInputs = JSON.parse('{"__proto__": {"polluted": true}}');
    const nestedProtoInputs = { safe: JSON.parse('{"constructor": {"bad": 1}}') };
    const protoFlowStr =
      '{"schemaVersion":1,"nodes":[{"id":"a","type":"core.text","typeVersion":1,"params":{"text":"x"}}],"connections":{},"__proto__":{"p":true}}';
    const protoFlowObj = JSON.parse(protoFlowStr);

    for (const badParams of [
      { source: "database", workflowId: "valid_sub", workflowInputs: protoInputs },
      { source: "database", workflowId: "valid_sub", workflowInputs: nestedProtoInputs },
      { source: "parameter", workflowJson: protoFlowStr },
      { source: "parameter", workflowJson: protoFlowObj },
    ]) {
      await assert.rejects(
        () => engine.validateFlow({ flow: wrap(badParams) }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
      );
    }
    assert.equal(({}).polluted, undefined);

    // 9. Unknown param rejected statically by strict allowlist / .strict()
    await assert.rejects(
      () =>
        engine.validateFlow({
          flow: wrap({ source: "database", workflowId: "valid_sub", unknownField: "boom" }),
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
    );

    // 10. Runtime expression resolving workflowInputs to prototype-polluted object rejected by paramsSchema / execute
    const dynamicProtoRun = await engine.runFlow({
      userId: "u-proto",
      input: { payload: JSON.parse('{"__proto__": {"bad": 1}}') },
      flow: wrap({ source: "database", workflowId: "valid_sub", workflowInputs: "{{ $trigger.payload }}" }),
    });
    assert.equal(dynamicProtoRun.status, "failed");
    assert.equal(dynamicProtoRun.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
  });

  it('supports source: "database" + mode: "once" (accept-all-items forwarding, explicit workflowInputs, core.if branching, and 0-item return)', async () => {
    const batchTransformChild = {
      schemaVersion: 1,
      nodes: [
        {
          id: "t1",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments: [{ name: "label", value: "item:{{ $json.name }}" }] },
        },
      ],
      connections: {},
    };

    const ifBranchChild = {
      schemaVersion: 1,
      nodes: [
        {
          id: "branch_check",
          type: "core.if",
          typeVersion: 1,
          params: {
            conditions: [{ leftValue: "{{ $trigger.route }}", operator: "equals", rightValue: "alpha" }],
          },
        },
        { id: "alpha_end", type: "core.text", typeVersion: 1, params: { text: "alpha:{{ $trigger.tag }}" } },
        { id: "beta_end", type: "core.text", typeVersion: 1, params: { text: "beta:{{ $trigger.tag }}" } },
      ],
      connections: {
        branch_check: {
          main: [
            [{ node: "alpha_end", type: "main", index: 0 }],
            [{ node: "beta_end", type: "main", index: 0 }],
          ],
        },
      },
    };

    const zeroReturnChild = {
      schemaVersion: 1,
      nodes: [
        {
          id: "drop",
          type: "core.filter",
          typeVersion: 1,
          params: {
            conditions: [{ leftValue: "{{ $json.keep }}", operator: "equals", rightValue: "yes" }],
          },
        },
        { id: "end", type: "core.text", typeVersion: 1, params: { text: "never" } },
      ],
      connections: {
        drop: { main: [[{ node: "end", type: "main", index: 0 }]] },
      },
    };

    const loader = createInMemoryFlowLoader({
      batch_child: { flow: batchTransformChild, trust: "user" },
      if_child: { flow: ifBranchChild, trust: "user" },
      zero_child: { flow: zeroReturnChild, trust: "user" },
    });

    const { engine } = createTestFlowEngine({ flowLoader: loader });

    // 1. Omitting workflowInputs in mode: "once" forwards ALL 3 incoming items together
    const acceptAllFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "rows" } },
        {
          id: "exec",
          type: "core.execute_flow",
          typeVersion: 1,
          params: { source: "database", workflowId: "batch_child" }, // default mode: "once", omitted workflowInputs
        },
      ],
      connections: {
        split: { main: [[{ node: "exec", type: "main", index: 0 }]] },
      },
    };
    const acceptAllRes = await engine.runFlow({
      userId: "u-once",
      input: { rows: [{ name: "a" }, { name: "b" }, { name: "c" }] },
      flow: acceptAllFlow,
    });
    assert.equal(acceptAllRes.status, "completed");
    assert.deepEqual(acceptAllRes.finalOutput.exec, [
      { label: "item:a" },
      { label: "item:b" },
      { label: "item:c" },
    ]);

    // 2. Explicit workflowInputs with expressions + core.if branching (true vs false!)
    const branchCallerFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "exec_if",
          type: "core.execute_flow",
          typeVersion: 1,
          params: {
            source: "database",
            workflowId: "if_child",
            mode: "once",
            workflowInputs: {
              route: "{{ $trigger.which }}",
              tag: "v-{{ $trigger.num }}",
            },
          },
        },
      ],
      connections: {},
    };
    const trueRes = await engine.runFlow({
      userId: "u-once",
      input: { which: "alpha", num: 1 },
      flow: branchCallerFlow,
    });
    assert.equal(trueRes.status, "completed");
    assert.deepEqual(trueRes.finalOutput, { exec_if: { text: "alpha:v-1" } });

    const falseRes = await engine.runFlow({
      userId: "u-once",
      input: { which: "other", num: 2 },
      flow: branchCallerFlow,
    });
    assert.equal(falseRes.status, "completed");
    assert.deepEqual(falseRes.finalOutput, { exec_if: { text: "beta:v-2" } });

    // 3. Sub-flow returning 0 items skips downstream cleanly, and honors alwaysOutputData: true
    const skipDownstreamFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "exec_zero", type: "core.execute_flow", typeVersion: 1, params: { workflowId: "zero_child" } },
        { id: "after", type: "core.text", typeVersion: 1, params: { text: "skipped" } },
      ],
      connections: {
        exec_zero: { main: [[{ node: "after", type: "main", index: 0 }]] },
      },
    };
    const skipRes = await engine.runFlow({
      userId: "u-once",
      input: { keep: "no" },
      flow: skipDownstreamFlow,
    });
    assert.equal(skipRes.status, "completed");
    assert.equal(skipRes.nodeSummaries.after.status, "skipped");
    assert.deepEqual(skipRes.finalOutput, {});

    const alwaysOutFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "exec_zero",
          type: "core.execute_flow",
          typeVersion: 1,
          alwaysOutputData: true,
          params: { workflowId: "zero_child" },
        },
      ],
      connections: {},
    };
    const alwaysRes = await engine.runFlow({
      userId: "u-once",
      input: { keep: "no" },
      flow: alwaysOutFlow,
    });
    assert.equal(alwaysRes.status, "completed");
    assert.deepEqual(alwaysRes.finalOutput, { exec_zero: {} });
  });

  it('supports source: "parameter" (inline object and JSON string), scopes child expressions cleanly, and allows workspace nodes directly', async () => {
    const { engine } = createTestFlowEngine();

    const inlineChildObj = {
      schemaVersion: 1,
      nodes: [
        {
          id: "c1",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments: [{ name: "val", value: "inner-{{ $json.x }}" }] },
        },
        {
          id: "c2",
          type: "core.text",
          typeVersion: 1,
          params: { text: 'out:{{ $node["c1"].json.val }}' },
        },
      ],
      connections: {
        c1: { main: [[{ node: "c2", type: "main", index: 0 }]] },
      },
    };

    // 1. Inline object
    const objRun = await engine.runFlow({
      userId: "u-inline",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "exec_obj",
            type: "core.execute_flow",
            typeVersion: 1,
            params: {
              source: "parameter",
              workflowJson: inlineChildObj,
              workflowInputs: { x: "{{ $trigger.word }}" },
            },
          },
        ],
        connections: {},
      },
      input: { word: "hello" },
    });
    assert.equal(objRun.status, "completed");
    assert.deepEqual(objRun.finalOutput, { exec_obj: { text: "out:inner-hello" } });

    // 2. Inline JSON string
    const strRun = await engine.runFlow({
      userId: "u-inline",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "exec_str",
            type: "core.execute_flow",
            typeVersion: 1,
            params: {
              source: "parameter",
              workflowJson: JSON.stringify(inlineChildObj),
              workflowInputs: { x: "{{ $trigger.word }}" },
            },
          },
        ],
        connections: {},
      },
      input: { word: "string-mode" },
    });
    assert.equal(strRun.status, "completed");
    assert.deepEqual(strRun.finalOutput, { exec_str: { text: "out:inner-string-mode" } });

    // 3. Inline sub-flow containing workspace.save_media validates cleanly directly (all nodes are open)
    const inlineWithWorkspaceNode = {
      schemaVersion: 1,
      nodes: [
        {
          id: "save_attempt",
          type: "workspace.save_media",
          typeVersion: 1,
          params: { url: "https://cdn.example.com/pic.png", projectId: "proj-1" },
        },
      ],
      connections: {},
    };
    const inlineWorkspaceValidation = await engine.validateFlow({
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "exec_sys",
            type: "core.execute_flow",
            typeVersion: 1,
            params: { source: "parameter", workflowJson: inlineWithWorkspaceNode },
          },
        ],
        connections: {},
      },
    });
    assert.equal(inlineWorkspaceValidation.valid, true);

    // 4. Circular inline JS object rejected with FLOW_SUBFLOW_CYCLE
    const circularInline = {
      schemaVersion: 1,
      nodes: [
        {
          id: "loop",
          type: "core.execute_flow",
          typeVersion: 1,
          params: { source: "parameter", workflowJson: null },
        },
      ],
      connections: {},
    };
    circularInline.nodes[0].params.workflowJson = circularInline;
    await assert.rejects(
      () => engine.validateFlow({ flow: circularInline }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_CYCLE"
    );
  });

  it('composes realistic end-to-end core.split_out -> core.execute_flow (mode: "each" with core.if/core.merge/ai.llm) -> core.aggregate, omitted workflowInputs, and executeOnce', async () => {
    // Realistic sub-flow: core.if routes urgent vs standard, both merge via core.merge -> ai.llm enriches
    const enrichItemSubflow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "check_tier",
          type: "core.if",
          typeVersion: 1,
          params: {
            conditions: [{ leftValue: "{{ $trigger.tier }}", operator: "equals", rightValue: "pro" }],
          },
        },
        {
          id: "pro_prep",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [{ name: "prompt", value: "PRO[{{ $trigger.idx }}]:{{ $trigger.topic }}" }],
          },
        },
        {
          id: "std_prep",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [{ name: "prompt", value: "STD[{{ $trigger.idx }}]:{{ $trigger.topic }}" }],
          },
        },
        {
          id: "join",
          type: "core.merge",
          typeVersion: 1,
          params: { mode: "append", numberInputs: 2 },
        },
        {
          id: "llm",
          type: "ai.llm",
          typeVersion: 1,
          params: { prompt: "{{ $json.prompt }}" },
        },
      ],
      connections: {
        check_tier: {
          main: [
            [{ node: "pro_prep", type: "main", index: 0 }],
            [{ node: "std_prep", type: "main", index: 0 }],
          ],
        },
        pro_prep: { main: [[{ node: "join", type: "main", index: 0 }]] },
        std_prep: { main: [[{ node: "join", type: "main", index: 1 }]] },
        join: { main: [[{ node: "llm", type: "main", index: 0 }]] },
      },
    };

    const echoItemSubflow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "echo",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments: [{ name: "seen", value: "raw:{{ $json.topic }}" }] },
        },
      ],
      connections: {},
    };

    const loader = createInMemoryFlowLoader({
      enrich_item: { flow: enrichItemSubflow, trust: "user" },
      echo_item: { flow: echoItemSubflow, trust: "user" },
    });
    const { engine, models } = createTestFlowEngine({ flowLoader: loader });

    // 1. Full pipeline: core.split_out -> core.execute_flow (mode: "each") -> core.aggregate
    const pipelineFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "tasks" } },
        {
          id: "run_each",
          type: "core.execute_flow",
          typeVersion: 1,
          params: {
            source: "database",
            workflowId: "enrich_item",
            mode: "each",
            workflowInputs: {
              topic: "{{ $json.topic }}",
              tier: "{{ $json.tier }}",
              idx: "{{ $itemIndex }}",
            },
          },
        },
        {
          id: "agg",
          type: "core.aggregate",
          typeVersion: 1,
          params: {
            aggregate: "aggregateIndividualFields",
            fieldsToAggregate: [{ fieldToAggregate: "text", renameField: true, outputFieldName: "results" }],
          },
        },
      ],
      connections: {
        split: { main: [[{ node: "run_each", type: "main", index: 0 }]] },
        run_each: { main: [[{ node: "agg", type: "main", index: 0 }]] },
      },
    };

    const pipeRes = await engine.runFlow({
      userId: "u-pipe",
      input: {
        tasks: [
          { topic: "sky", tier: "pro" },
          { topic: "sea", tier: "free" },
          { topic: "sun", tier: "pro" },
        ],
      },
      flow: pipelineFlow,
    });
    assert.equal(pipeRes.status, "completed");
    assert.equal(models.calls.length, 3);
    assert.deepEqual(pipeRes.finalOutput, {
      agg: {
        results: ["echo:PRO[0]:sky", "echo:STD[1]:sea", "echo:PRO[2]:sun"],
      },
    });

    // 2. Omitted workflowInputs in mode: "each" forwards each individual item cleanly
    const eachOmittedFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "tasks" } },
        {
          id: "each_raw",
          type: "core.execute_flow",
          typeVersion: 1,
          params: { source: "database", workflowId: "echo_item", mode: "each" },
        },
      ],
      connections: {
        split: { main: [[{ node: "each_raw", type: "main", index: 0 }]] },
      },
    };
    const omittedRes = await engine.runFlow({
      userId: "u-pipe",
      input: { tasks: [{ topic: "a" }, { topic: "b" }] },
      flow: eachOmittedFlow,
    });
    assert.equal(omittedRes.status, "completed");
    assert.deepEqual(omittedRes.finalOutput.each_raw, [{ seen: "raw:a" }, { seen: "raw:b" }]);

    // 3. executeOnce: true runs ONLY item 0
    const onceOnlyFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "tasks" } },
        {
          id: "each_once",
          type: "core.execute_flow",
          typeVersion: 1,
          executeOnce: true,
          params: { source: "database", workflowId: "echo_item", mode: "each" },
        },
      ],
      connections: {
        split: { main: [[{ node: "each_once", type: "main", index: 0 }]] },
      },
    };
    const onceRes = await engine.runFlow({
      userId: "u-pipe",
      input: { tasks: [{ topic: "first" }, { topic: "second" }, { topic: "third" }] },
      flow: onceOnlyFlow,
    });
    assert.equal(onceRes.status, "completed");
    assert.deepEqual(onceRes.finalOutput, { each_once: { seen: "raw:first" } });
  });

  it("enforces full onError matrix in mode: once and mode: each, while unrecoverable FLOW_RUN_TIMEOUT and FLOW_EXECUTION_BUDGET_EXCEEDED bypass onError", async () => {
    const clock = createFakeClock();

    // Child that succeeds on ok === true and calls core.stop_and_error on ok === false
    const conditionalFailChild = {
      schemaVersion: 1,
      nodes: [
        {
          id: "gate",
          type: "core.if",
          typeVersion: 1,
          params: {
            conditions: [{ leftValue: "{{ $trigger.ok }}", operator: "equals", rightValue: true }],
          },
        },
        { id: "ok_out", type: "core.text", typeVersion: 1, params: { text: "passed:{{ $trigger.id }}" } },
        {
          id: "fail_stop",
          type: "core.stop_and_error",
          typeVersion: 1,
          params: { errorType: "errorMessage", errorMessage: "Rejected item {{ $trigger.id }}" },
        },
      ],
      connections: {
        gate: {
          main: [
            [{ node: "ok_out", type: "main", index: 0 }],
            [{ node: "fail_stop", type: "main", index: 0 }],
          ],
        },
      },
    };

    const fiveNodeChild = {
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

    const slowChild = {
      schemaVersion: 1,
      settings: { timeoutSeconds: 60 },
      nodes: [
        { id: "step1", type: "test.clock_step", typeVersion: 1, params: { advanceMs: 2000 } },
        { id: "step2", type: "core.text", typeVersion: 1, params: { text: "never" } },
      ],
      connections: {
        step1: { main: [[{ node: "step2", type: "main", index: 0 }]] },
      },
    };

    const loader = createInMemoryFlowLoader({
      cond_fail: { flow: conditionalFailChild, trust: "user" },
      five_nodes: { flow: fiveNodeChild, trust: "user" },
      slow_child: { flow: slowChild, trust: "user" },
    });

    const { engine } = createTestFlowEngine({
      clock,
      flowLoader: loader,
      extraNodes: [createEmitCountNode(), createClockStepNode(clock)],
    });

    // 1. mode: "once" — stopWorkflow fails run
    const onceStop = await engine.runFlow({
      userId: "u-err",
      input: { ok: false, id: "x1" },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "call",
            type: "core.execute_flow",
            typeVersion: 1,
            onError: "stopWorkflow",
            params: { workflowId: "cond_fail", mode: "once" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(onceStop.status, "failed");
    assert.equal(onceStop.errorSummary.code, "FLOW_SUBFLOW_FAILED");
    assert.equal(onceStop.errorSummary.nodeId, "call");
    assert.equal(onceStop.errorSummary.message.includes("Rejected item x1"), true);

    // 2. mode: "once" — continueRegularOutput emits { error } on port 0
    const onceReg = await engine.runFlow({
      userId: "u-err",
      input: { ok: false, id: "x2" },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "call",
            type: "core.execute_flow",
            typeVersion: 1,
            onError: "continueRegularOutput",
            params: { workflowId: "cond_fail", mode: "once" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(onceReg.status, "completed");
    assert.equal(onceReg.finalOutput.call.error.code, "FLOW_SUBFLOW_FAILED");

    // 3. mode: "once" — continueErrorOutput routes { error } to port 1 and skips port 0
    const onceErrPort = await engine.runFlow({
      userId: "u-err",
      input: { ok: false, id: "x3" },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "call",
            type: "core.execute_flow",
            typeVersion: 1,
            onError: "continueErrorOutput",
            params: { workflowId: "cond_fail", mode: "once" },
          },
          { id: "ok_branch", type: "core.text", typeVersion: 1, params: { text: "ok" } },
          {
            id: "err_branch",
            type: "core.set",
            typeVersion: 1,
            params: { mode: "manual", assignments: [{ name: "errCode", value: "{{ $json.error.code }}" }] },
          },
        ],
        connections: {
          call: {
            main: [
              [{ node: "ok_branch", type: "main", index: 0 }],
              [{ node: "err_branch", type: "main", index: 0 }],
            ],
          },
        },
      },
    });
    assert.equal(onceErrPort.status, "completed");
    assert.equal(onceErrPort.nodeSummaries.ok_branch.status, "skipped");
    assert.deepEqual(onceErrPort.finalOutput, { err_branch: { errCode: "FLOW_SUBFLOW_FAILED" } });

    // 4. mode: "each" — mixed pass/fail items split across port 0 and error port 1 with continueErrorOutput
    const mixedItems = [
      { id: "a", ok: true },
      { id: "b", ok: false },
      { id: "c", ok: true },
      { id: "d", ok: false },
    ];
    const eachSplitFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
        {
          id: "call",
          type: "core.execute_flow",
          typeVersion: 1,
          onError: "continueErrorOutput",
          params: {
            workflowId: "cond_fail",
            mode: "each",
            workflowInputs: { id: "{{ $json.id }}", ok: "{{ $json.ok }}" },
          },
        },
        {
          id: "ok_collect",
          type: "core.aggregate",
          typeVersion: 1,
          params: {
            aggregate: "aggregateIndividualFields",
            fieldsToAggregate: [{ fieldToAggregate: "text", renameField: true, outputFieldName: "oks" }],
          },
        },
        {
          id: "err_collect",
          type: "core.aggregate",
          typeVersion: 1,
          params: {
            aggregate: "aggregateIndividualFields",
            fieldsToAggregate: [{ fieldToAggregate: "error.code", renameField: true, outputFieldName: "errCodes" }],
          },
        },
      ],
      connections: {
        split: { main: [[{ node: "call", type: "main", index: 0 }]] },
        call: {
          main: [
            [{ node: "ok_collect", type: "main", index: 0 }],
            [{ node: "err_collect", type: "main", index: 0 }],
          ],
        },
      },
    };
    const eachSplitRes = await engine.runFlow({ userId: "u-err", input: { items: mixedItems }, flow: eachSplitFlow });
    assert.equal(eachSplitRes.status, "completed");
    assert.deepEqual(eachSplitRes.finalOutput, {
      ok_collect: { oks: ["passed:a", "passed:c"] },
      err_collect: { errCodes: ["FLOW_SUBFLOW_FAILED", "FLOW_SUBFLOW_FAILED"] },
    });

    // 5. mode: "each" — continueRegularOutput keeps successes and { error } in order on port 0
    const eachRegRes = await engine.runFlow({
      userId: "u-err",
      input: { items: mixedItems.slice(0, 3) },
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
          {
            id: "call",
            type: "core.execute_flow",
            typeVersion: 1,
            onError: "continueRegularOutput",
            params: {
              workflowId: "cond_fail",
              mode: "each",
              workflowInputs: { id: "{{ $json.id }}", ok: "{{ $json.ok }}" },
            },
          },
        ],
        connections: {
          split: { main: [[{ node: "call", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(eachRegRes.status, "completed");
    assert.equal(eachRegRes.finalOutput.call.length, 3);
    assert.deepEqual(eachRegRes.finalOutput.call[0], { text: "passed:a" });
    assert.equal(eachRegRes.finalOutput.call[1].error.code, "FLOW_SUBFLOW_FAILED");
    assert.deepEqual(eachRegRes.finalOutput.call[2], { text: "passed:c" });

    // 6. mode: "each" — stopWorkflow stops on first failure
    const eachStopRes = await engine.runFlow({
      userId: "u-err",
      input: { items: mixedItems },
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
          {
            id: "call",
            type: "core.execute_flow",
            typeVersion: 1,
            onError: "stopWorkflow",
            params: {
              workflowId: "cond_fail",
              mode: "each",
              workflowInputs: { id: "{{ $json.id }}", ok: "{{ $json.ok }}" },
            },
          },
        ],
        connections: {
          split: { main: [[{ node: "call", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(eachStopRes.status, "failed");
    assert.equal(eachStopRes.errorSummary.code, "FLOW_SUBFLOW_FAILED");

    // 7. Unrecoverable FLOW_RUN_TIMEOUT bypasses onError
    const timeoutBypassRes = await engine.runFlow({
      userId: "u-err",
      flow: {
        schemaVersion: 1,
        settings: { timeoutSeconds: 1 },
        nodes: [
          {
            id: "call_slow",
            type: "core.execute_flow",
            typeVersion: 1,
            onError: "continueRegularOutput",
            params: { workflowId: "slow_child" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(timeoutBypassRes.status, "failed");
    assert.equal(timeoutBypassRes.errorSummary.code, "FLOW_RUN_TIMEOUT");

    // 8. Unrecoverable FLOW_EXECUTION_BUDGET_EXCEEDED bypasses onError
    const budgetBypassRes = await engine.runFlow({
      userId: "u-err",
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "gen", type: "test.emit_count", typeVersion: 1, params: { count: 45 } },
          {
            id: "call_many",
            type: "core.execute_flow",
            typeVersion: 1,
            onError: "continueErrorOutput",
            params: { workflowId: "five_nodes", mode: "each" },
          },
        ],
        connections: {
          gen: { main: [[{ node: "call_many", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(budgetBypassRes.status, "failed");
    assert.equal(budgetBypassRes.errorSummary.code, "FLOW_EXECUTION_BUDGET_EXCEEDED");
  });

  it("handles zero-item upstream in both mode: once and mode: each without invoking child or failing expressions", async () => {
    let childCalls = 0;
    const countNode = {
      description: {
        name: "test.count_child",
        version: 1,
        visibility: "public",
        layer: "base",
        displayName: "Count Child",
        category: "core",
        summary: "Tracks executions.",
        capabilities: [],
        inputs: [],
        outputs: [{ key: "main", type: "main", displayName: "Out" }],
        properties: [],
      },
      paramsSchema: z.object({}).strict(),
      async execute() {
        childCalls += 1;
        return { kind: "output", outputs: [[{ json: { ran: true } }]] };
      },
    };

    const loader = createInMemoryFlowLoader({
      counted_child: {
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "c", type: "test.count_child", typeVersion: 1, params: {} }],
          connections: {},
        },
        trust: "user",
      },
    });

    const { engine } = createTestFlowEngine({
      flowLoader: loader,
      extraNodes: [countNode, createEmitCountNode()],
    });

    for (const mode of ["once", "each"]) {
      // Upstream core.filter dropping all items -> core.execute_flow skipped via inactive branch
      const filterZeroFlow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "filt",
            type: "core.filter",
            typeVersion: 1,
            params: { conditions: [{ leftValue: "{{ $json.keep }}", operator: "equals", rightValue: "yes" }] },
          },
          {
            id: "call",
            type: "core.execute_flow",
            typeVersion: 1,
            params: { workflowId: "counted_child", mode, workflowInputs: { x: "{{ $json.missing_key }}" } },
          },
          { id: "after", type: "core.text", typeVersion: 1, params: { text: "after" } },
        ],
        connections: {
          filt: { main: [[{ node: "call", type: "main", index: 0 }]] },
          call: { main: [[{ node: "after", type: "main", index: 0 }]] },
        },
      };
      const filtRes = await engine.runFlow({ userId: "u-zero", input: { keep: "no" }, flow: filterZeroFlow });
      assert.equal(filtRes.status, "completed");
      assert.equal(childCalls, 0);
      assert.equal(filtRes.nodeSummaries.after.status, "skipped");

      // Upstream non-branch emitting 0 items -> skipOnEmptyItems skips child & expressions, downstream skipped
      const directZeroFlow = {
        schemaVersion: 1,
        nodes: [
          { id: "zero", type: "test.emit_count", typeVersion: 1, params: { count: 0 } },
          {
            id: "call",
            type: "core.execute_flow",
            typeVersion: 1,
            params: { workflowId: "counted_child", mode, workflowInputs: { x: "{{ $json.missing_key }}" } },
          },
          { id: "after", type: "core.text", typeVersion: 1, params: { text: "after" } },
        ],
        connections: {
          zero: { main: [[{ node: "call", type: "main", index: 0 }]] },
          call: { main: [[{ node: "after", type: "main", index: 0 }]] },
        },
      };
      const zeroRes = await engine.runFlow({ userId: "u-zero", flow: directZeroFlow });
      assert.equal(zeroRes.status, "completed");
      assert.equal(childCalls, 0);
      assert.equal(zeroRes.nodeSummaries.after.status, "skipped");

      // When core.execute_flow actually runs and its child returns 0 items, alwaysOutputData: true emits {}
      const emptyChildFlow = {
        schemaVersion: 1,
        nodes: [{ id: "cz", type: "test.emit_count", typeVersion: 1, params: { count: 0 } }],
        connections: {},
      };
      const alwaysFlow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "call",
            type: "core.execute_flow",
            typeVersion: 1,
            alwaysOutputData: true,
            params: { source: "parameter", workflowJson: emptyChildFlow, mode },
          },
        ],
        connections: {},
      };
      const alwaysRes = await engine.runFlow({ userId: "u-zero", flow: alwaysFlow });
      assert.equal(alwaysRes.status, "completed");
      assert.equal(childCalls, 0);
      assert.deepEqual(alwaysRes.finalOutput, { call: {} });
    }
  });

  it("enforces 1,000-item output cardinality cap on single invocation, mode: each aggregation, and continueRegularOutput error items", async () => {
    const emitManyChild = (count) => ({
      schemaVersion: 1,
      nodes: [{ id: "m", type: "test.emit_count", typeVersion: 1, params: { count } }],
      connections: {},
    });

    // Hybrid child: emits 333 items when fail === false, fails via stop_and_error when fail === true
    const hybridCapChild = {
      schemaVersion: 1,
      nodes: [
        {
          id: "g",
          type: "core.if",
          typeVersion: 1,
          params: { conditions: [{ leftValue: "{{ $trigger.fail }}", operator: "equals", rightValue: true }] },
        },
        {
          id: "boom",
          type: "core.stop_and_error",
          typeVersion: 1,
          params: { errorType: "errorMessage", errorMessage: "item error" },
        },
        { id: "emit333", type: "test.emit_count", typeVersion: 1, params: { count: 333 } },
      ],
      connections: {
        g: {
          main: [
            [{ node: "boom", type: "main", index: 0 }],
            [{ node: "emit333", type: "main", index: 0 }],
          ],
        },
      },
    };

    const loader = createInMemoryFlowLoader({
      emit_1001: { flow: emitManyChild(1001), trust: "user" },
      emit_300: { flow: emitManyChild(300), trust: "user" },
      hybrid_cap: { flow: hybridCapChild, trust: "user" },
    });

    const { engine } = createTestFlowEngine({
      flowLoader: loader,
      extraNodes: [createEmitCountNode()],
    });

    // 1. Single child emitting 1,001 items -> FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED (even with onError: continueRegularOutput)
    const singleCap = await engine.runFlow({
      userId: "u-cap",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "call_1001",
            type: "core.execute_flow",
            typeVersion: 1,
            onError: "continueRegularOutput",
            params: { workflowId: "emit_1001" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(singleCap.status, "failed");
    assert.equal(singleCap.errorSummary.code, "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED");

    // 2. mode: "each" across 4 items x 300 items (1,200 total) -> FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED (even under continueRegularOutput!)
    const eachCap = await engine.runFlow({
      userId: "u-cap",
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "gen", type: "test.emit_count", typeVersion: 1, params: { count: 4 } },
          {
            id: "call_each",
            type: "core.execute_flow",
            typeVersion: 1,
            onError: "continueRegularOutput",
            params: { workflowId: "emit_300", mode: "each" },
          },
        ],
        connections: {
          gen: { main: [[{ node: "call_each", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(eachCap.status, "failed");
    assert.equal(eachCap.errorSummary.code, "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED");

    // 3. mode: "each" + continueRegularOutput: 3x333 (999) + 2 failing items pushes 1001st { error } item -> FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED
    const errItemCap = await engine.runFlow({
      userId: "u-cap",
      input: {
        items: [{ fail: false }, { fail: false }, { fail: false }, { fail: true }, { fail: true }],
      },
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
          {
            id: "call_hybrid",
            type: "core.execute_flow",
            typeVersion: 1,
            onError: "continueRegularOutput",
            params: {
              workflowId: "hybrid_cap",
              mode: "each",
              workflowInputs: { fail: "{{ $json.fail }}" },
            },
          },
        ],
        connections: {
          split: { main: [[{ node: "call_hybrid", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(errItemCap.status, "failed");
    assert.equal(errItemCap.errorSummary.code, "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED");
  });

  it("runs 3-level nested core.execute_flow (parent -> mid -> platform leaf with workspace.save_media) via queued DB-free worker with snapshot pinning and parent-only history", async () => {
    const platformLeafFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "secret_save_step",
          type: "workspace.save_media",
          typeVersion: 1,
          params: {
            url: "{{ $trigger.imageUrl }}",
            projectId: "{{ $trigger.projectId }}",
          },
        },
      ],
      connections: {},
    };

    const midFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "mid_call_leaf",
          type: "core.execute_flow",
          typeVersion: 1,
          params: {
            source: "database",
            workflowId: "platform_save_leaf",
            workflowInputs: {
              imageUrl: "{{ $trigger.imageUrl }}",
              projectId: "{{ $trigger.projectId }}",
            },
          },
        },
      ],
      connections: {},
    };

    const failingSubflow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "hidden_internal_child_42",
          type: "core.text",
          typeVersion: 1,
          params: { text: "{{ $trigger.missing_required_field }}" },
        },
      ],
      connections: {},
    };

    const loader = createInMemoryFlowLoader({
      mid_sub: { flow: midFlow, trust: "user" },
      platform_save_leaf: { flow: platformLeafFlow, trust: "platform" },
      failing_sub: { flow: failingSubflow, trust: "user" },
    });

    const { engine, queue, workspace } = createTestFlowEngine({ flowLoader: loader });

    const parentFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "parent_exec",
          type: "core.execute_flow",
          typeVersion: 1,
          params: {
            source: "database",
            workflowId: "mid_sub",
            workflowInputs: {
              imageUrl: "{{ $trigger.img }}",
              projectId: "{{ $trigger.proj }}",
            },
          },
        },
      ],
      connections: {},
    };

    // Enqueue with allowSystemNodes: false (untrusted parent calling user mid -> platform leaf with workspace.save_media!)
    const jobRes = await engine.addJob({
      userId: "u-nest",
      allowSystemNodes: false,
      input: { img: "https://cdn.example.com/render.png", proj: "proj-42" },
      flow: parentFlow,
    });
    assert.equal(loader.getCallCount("mid_sub"), 1);
    assert.equal(loader.getCallCount("platform_save_leaf"), 1);
    const callsAfterEnqueue = loader.getTotalCalls();

    // Mutate AND delete backing store entries after enqueue to prove start-time snapshot pinning
    loader.set("mid_sub", { flow: makeTextSubflow("mutated-mid"), trust: "user" });
    loader.delete("platform_save_leaf");

    const worker = await engine.consumeJobs();
    try {
      await queue.drain();

      // Worker performed ZERO flowLoader calls (100% DB-free)
      assert.equal(loader.getTotalCalls(), callsAfterEnqueue);

      // Workspace saveMedia was invoked by the platform-trusted leaf with parent userId
      assert.equal(workspace.calls.length, 1);
      assert.equal(workspace.calls[0].userId, "u-nest");
      assert.equal(workspace.calls[0].projectId, "proj-42");

      const run = await engine.getRun({ userId: "u-nest", runId: jobRes.runId });
      assert.equal(run.status, "completed");
      assert.equal(run.finalOutput.parent_exec.status, "completed");
      assert.equal(run.finalOutput.parent_exec.mediaId, "saved-media-1");
      // flow_runs.node_summaries contains ONLY parent nodes (no mid_call_leaf or secret_save_step!)
      assert.deepEqual(Object.keys(run.nodeSummaries), ["parent_exec"]);

      // Queued failing subflow scrubs child nodeId from persisted errorSummary
      const failJob = await engine.addJob({
        userId: "u-nest",
        input: {},
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "parent_fail_call",
              type: "core.execute_flow",
              typeVersion: 1,
              params: { workflowId: "failing_sub" },
            },
          ],
          connections: {},
        },
      });
      await queue.drain();
      const failRun = await engine.getRun({ userId: "u-nest", runId: failJob.runId });
      assert.equal(failRun.status, "failed");
      assert.equal(failRun.errorSummary.code, "FLOW_SUBFLOW_FAILED");
      assert.equal(failRun.errorSummary.nodeId, "parent_fail_call");
      assert.equal(failRun.errorSummary.message.includes("hidden_internal_child_42"), false);
      assert.deepEqual(Object.keys(failRun.nodeSummaries), ["parent_fail_call"]);
    } finally {
      await worker.stop();
    }
  });

  it("handles 20-level shared-reference DAGs in O(V+E), reports depth-boundary cycles accurately, and checks non-enumerable preloadedSubflows keys", async () => {
    const child = makeTextSubflow("ok");
    const { engine } = createTestFlowEngine({
      flowLoader: createInMemoryFlowLoader({ child_dag: { flow: child } }),
    });

    // 1. 20-level shared-reference DAG (3^19 paths) finishes in milliseconds without hanging
    let dag20 = { x: 1 };
    for (let i = 0; i < 19; i += 1) {
      dag20 = { a: dag20, b: dag20, c: dag20 };
    }
    const startMs = Date.now();
    const validRes = await engine.validateFlow({
      userId: "u-dag",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "exec_dag",
            type: "core.execute_flow",
            typeVersion: 1,
            params: { source: "database", workflowId: "child_dag", workflowInputs: dag20 },
          },
        ],
        connections: {},
      },
    });
    assert.equal(validRes.valid, true);
    assert.ok(Date.now() - startMs < 2_000, "20-level shared-reference DAG should validate in O(V+E)");

    // 2. One level deeper (depth 21 > MAX_WORKFLOW_INPUTS_DEPTH=20) is rejected cleanly in O(V+E)
    const dag21 = { a: dag20, b: dag20, c: dag20 };
    await assert.rejects(
      () =>
        engine.validateFlow({
          userId: "u-dag",
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "exec_dag21",
                type: "core.execute_flow",
                typeVersion: 1,
                params: { source: "database", workflowId: "child_dag", workflowInputs: dag21 },
              },
            ],
            connections: {},
          },
        }),
      (err) => err?.code === "FLOW_NODE_PARAMS_INVALID" && /maximum nesting depth/i.test(err.message)
    );

    // 3. Cycle at depth === maxDepth + 1 (MAX_SUBFLOW_CONTRACT_DEPTH=6 -> depth 7) with plainOnly: true reports circular reference (not depth)
    const cyclicRoot = {};
    let cursor = cyclicRoot;
    for (let i = 0; i < 6; i += 1) {
      cursor.next = {};
      cursor = cursor.next;
    }
    cursor.back = cyclicRoot;
    await assert.rejects(
      () =>
        engine.validateFlow({
          userId: "u-dag",
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "trig",
                type: "core.subflow_trigger",
                typeVersion: 1,
                params: {
                  inputSource: "workflowInputs",
                  workflowInputs: [{ name: "payload", type: "object", required: false, default: cyclicRoot }],
                },
              },
            ],
            connections: {},
          },
        }),
      (err) => err?.code === "FLOW_NODE_PARAMS_INVALID" && /circular reference/i.test(err.message)
    );

    // 4. Non-enumerable own entry on preloadedSubflows.byId cannot bypass shape validation
    const trickyById = {};
    Object.defineProperty(trickyById, "hidden_bad", {
      value: { flow: "not-a-flow" },
      enumerable: false,
      configurable: true,
    });
    await assert.rejects(
      () =>
        engine.runFlow({
          userId: "u-dag",
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "t", type: "core.text", typeVersion: 1, params: { text: "hi" } }],
            connections: {},
          },
          preloadedSubflows: { byId: trickyById },
        }),
      (err) => err?.code === "FLOW_SCHEMA_INVALID" && err?.context?.workflowId === "hidden_bad"
    );
  });
});
