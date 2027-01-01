/**
 * System 7 (`flow-engine`) — `core.loop@1` Bounded DAG-Safe Sub-Flow Loop Tests (Spec #70 / Ticket #71 / Rule R20).
 *
 * Strictly public-seam: imports ONLY `#flow-engine/tools`, `#shared`, `node:*`, and `tests/helpers/*`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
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
      summary: "Emits N items.",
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
      return { kind: "output", outputs: [[{ json: { ticked: true } }]] };
    },
  };
}

function makeStepCarryFlow() {
  return {
    schemaVersion: 1,
    nodes: [
      {
        id: "step_calc",
        type: "core.set",
        typeVersion: 1,
        params: {
          mode: "manual",
          assignments: [
            { name: "step", value: "{{ $json.step + 1 }}" },
            { name: "total", value: "{{ $json.total + $json.step + 1 }}" },
          ],
        },
      },
    ],
    connections: {},
  };
}

describe("System 7: Flow Engine — core.loop@1 Bounded DAG-Safe Sub-Flow Loop (Spec #70 / Ticket #71)", () => {
  it("exposes exact core.loop@1 catalog metadata in public listNodeTypes() without defaultTimeoutMs", async () => {
    const { engine } = createTestFlowEngine();
    const types = await engine.listNodeTypes();
    const loopDef = types.find((n) => n.name === "core.loop");

    assert.ok(loopDef, "core.loop must be exposed in public listNodeTypes()");
    assert.equal(loopDef.version, 1);
    assert.equal(loopDef.layer, "base");
    assert.equal(loopDef.category, "core");
    assert.equal(loopDef.displayName, "Loop");
    assert.equal(loopDef.defaultTimeoutMs, undefined);
    assert.deepEqual(loopDef.outputs, [{ key: "main", type: "main", displayName: "Output" }]);
    assert.deepEqual(
      loopDef.properties.map((p) => p.key),
      [
        "source",
        "workflowId",
        "workflowJson",
        "mode",
        "count",
        "conditions",
        "combinator",
        "options",
        "maxIterations",
        "outputMode",
        "onMaxIterations",
        "workflowInputs",
      ]
    );

    const byKey = Object.fromEntries(loopDef.properties.map((p) => [p.key, p]));
    assert.equal(byKey.count.supportsExpressions, true);
    assert.equal(byKey.conditions.supportsExpressions, true);
    assert.equal(byKey.workflowInputs.supportsExpressions, true);
    for (const staticKey of [
      "source",
      "workflowId",
      "workflowJson",
      "mode",
      "combinator",
      "options",
      "maxIterations",
      "outputMode",
      "onMaxIterations",
    ]) {
      assert.equal(byKey[staticKey].supportsExpressions, false, `${staticKey} must disallow expressions`);
    }
  });

  it("enforces strict static validation for workflowId, source, mode, count/conditions, maxIterations, byte cap, prototype keys, $node in conditions, and unknown params", async () => {
    const loader = createInMemoryFlowLoader({
      body: { flow: makeStepCarryFlow(), trust: "user" },
    });
    const { engine } = createTestFlowEngine({ flowLoader: loader });

    const wrap = (params, extraNodes = []) => ({
      schemaVersion: 1,
      nodes: [...extraNodes, { id: "loop_1", type: "core.loop", typeVersion: 1, params }],
      connections:
        extraNodes.length > 0
          ? { [extraNodes[0].id]: { main: [[{ node: "loop_1", type: "main", index: 0 }]] } }
          : {},
    });

    // 1. Expression workflowId -> FLOW_SUBFLOW_ID_EXPRESSION_FORBIDDEN
    await assert.rejects(
      () => engine.validateFlow({ flow: wrap({ source: "database", workflowId: "{{ $trigger.id }}", mode: "count", count: 2 }) }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_ID_EXPRESSION_FORBIDDEN"
    );

    // 2. Missing / mismatched source, mode, count, conditions, maxIterations, unknown params -> FLOW_NODE_PARAMS_INVALID
    const validCond = [{ leftValue: "{{ $json.n }}", operator: "lt", rightValue: 5 }];
    const hugeJson = JSON.stringify({
      schemaVersion: 1,
      nodes: [{ id: "a", type: "core.text", typeVersion: 1, params: { text: "x".repeat(260 * 1024) } }],
      connections: {},
    });
    const protoFlowStr =
      '{"schemaVersion":1,"nodes":[{"id":"a","type":"core.text","typeVersion":1,"params":{"text":"x"}}],"connections":{},"__proto__":{"p":true}}';
    const protoCond = [JSON.parse('{"leftValue":"{{ $json.n }}","operator":"lt","rightValue":5,"__proto__":{"bad":1}}')];
    const protoInputs = JSON.parse('{"__proto__": {"polluted": true}}');

    const invalidParamCases = [
      { name: "missing workflowId on database", params: { source: "database", mode: "count", count: 1 } },
      { name: "missing workflowJson on parameter", params: { source: "parameter", mode: "count", count: 1 } },
      { name: "mismatched workflowId + workflowJson", params: { source: "database", workflowId: "body", workflowJson: makeStepCarryFlow(), mode: "count", count: 1 } },
      { name: "count mode missing count", params: { workflowId: "body", mode: "count" } },
      { name: "count mode with conditions", params: { workflowId: "body", mode: "count", count: 2, conditions: validCond } },
      { name: "count > maxIterations", params: { workflowId: "body", mode: "count", count: 6, maxIterations: 5 } },
      { name: "while mode missing conditions", params: { workflowId: "body", mode: "while" } },
      { name: "while mode with count", params: { workflowId: "body", mode: "while", count: 2, conditions: validCond } },
      { name: "until mode missing conditions", params: { workflowId: "body", mode: "until" } },
      { name: "until mode empty conditions", params: { workflowId: "body", mode: "until", conditions: [] } },
      { name: "maxIterations = 0", params: { workflowId: "body", mode: "count", count: 0, maxIterations: 0 } },
      { name: "maxIterations = 51", params: { workflowId: "body", mode: "count", count: 1, maxIterations: 51 } },
      { name: "maxIterations expression", params: { workflowId: "body", mode: "count", count: 1, maxIterations: "{{ $trigger.max }}" } },
      { name: "oversized workflowJson > 256KB", params: { source: "parameter", workflowJson: hugeJson, mode: "count", count: 1 } },
      { name: "proto key in workflowJson string", params: { source: "parameter", workflowJson: protoFlowStr, mode: "count", count: 1 } },
      { name: "proto key in workflowInputs", params: { workflowId: "body", mode: "count", count: 1, workflowInputs: protoInputs } },
      { name: "proto key in conditions", params: { workflowId: "body", mode: "while", conditions: protoCond } },
      { name: "unknown param", params: { workflowId: "body", mode: "count", count: 1, bogus: true } },
      { name: "invalid outputMode", params: { workflowId: "body", mode: "count", count: 1, outputMode: "stream" } },
      { name: "invalid onMaxIterations", params: { workflowId: "body", mode: "count", count: 1, onMaxIterations: "retry" } },
    ];

    for (const tc of invalidParamCases) {
      await assert.rejects(
        () => engine.validateFlow({ flow: wrap(tc.params) }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID",
        `Expected FLOW_NODE_PARAMS_INVALID for: ${tc.name}`
      );
    }
    assert.equal(({}).polluted, undefined);

    // 3. $node["..."] inside conditions rejected with FLOW_NODE_PARAMS_INVALID
    await assert.rejects(
      () =>
        engine.validateFlow({
          flow: wrap(
            {
              workflowId: "body",
              mode: "while",
              conditions: [{ leftValue: '{{ $node["prev"].json.limit }}', operator: "gt", rightValue: 0 }],
            },
            [{ id: "prev", type: "core.text", typeVersion: 1, params: { text: "seed" } }]
          ),
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
    );

    // 4. Syntax error inside conditions rejected statically with EXPRESSION_SYNTAX_ERROR
    await assert.rejects(
      () =>
        engine.validateFlow({
          flow: wrap({
            workflowId: "body",
            mode: "while",
            conditions: [{ leftValue: "{{ $json.n = 5 }}", operator: "equals", rightValue: 5 }],
          }),
        }),
      (err) => err instanceof FlowValidationError && err.code === "EXPRESSION_SYNTAX_ERROR"
    );
  });

  it('supports mode: "count" carry-over chain (outputMode last & all -> core.aggregate), dynamic expression count, count: 0, and dynamic count > maxIterations', async () => {
    const loader = createInMemoryFlowLoader({
      step_carry: { flow: makeStepCarryFlow(), trust: "user" },
    });
    const { engine } = createTestFlowEngine({ flowLoader: loader });

    // 1. 5-iteration carry-over chain under outputMode: "last" (step 0->5, total 0+1+2+3+4+5 = 15)
    const lastRes = await engine.runFlow({
      userId: "u-count",
      input: { step: 0, total: 0 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "loop_last",
            type: "core.loop",
            typeVersion: 1,
            params: { workflowId: "step_carry", mode: "count", count: 5, outputMode: "last" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(lastRes.status, "completed");
    assert.deepEqual(lastRes.finalOutput, { loop_last: { step: 5, total: 15 } });

    // 2. Same 5-iteration carry-over chain under outputMode: "all" -> core.aggregate
    const allRes = await engine.runFlow({
      userId: "u-count",
      input: { step: 0, total: 0 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "loop_all",
            type: "core.loop",
            typeVersion: 1,
            params: { workflowId: "step_carry", mode: "count", count: 5, outputMode: "all" },
          },
          {
            id: "agg",
            type: "core.aggregate",
            typeVersion: 1,
            params: {
              aggregate: "aggregateIndividualFields",
              fieldsToAggregate: [{ fieldToAggregate: "total", renameField: true, outputFieldName: "totals" }],
            },
          },
        ],
        connections: {
          loop_all: { main: [[{ node: "agg", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(allRes.status, "completed");
    assert.deepEqual(allRes.finalOutput, { agg: { totals: [1, 3, 6, 10, 15] } });

    // 3. Dynamic expression count: "{{ $trigger.n }}"
    const dynRes = await engine.runFlow({
      userId: "u-count",
      input: { n: 3, step: 0, total: 0 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "loop_dyn",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "step_carry",
              mode: "count",
              count: "{{ $trigger.n }}",
              maxIterations: 5,
              workflowInputs: { step: 0, total: 0 },
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(dynRes.status, "completed");
    assert.deepEqual(dynRes.finalOutput, { loop_dyn: { step: 3, total: 6 } });

    // 4. Dynamic count > maxIterations rejected with FLOW_NODE_PARAMS_INVALID
    const dynOverRes = await engine.runFlow({
      userId: "u-count",
      input: { n: 8 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "loop_over",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "step_carry",
              mode: "count",
              count: "{{ $trigger.n }}",
              maxIterations: 5,
              workflowInputs: { step: 0, total: 0 },
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(dynOverRes.status, "failed");
    assert.equal(dynOverRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

    // 5. count: 0 -> outputMode "last" returns initial state; outputMode "all" emits 0 items & respects alwaysOutputData: true
    const zeroLast = await engine.runFlow({
      userId: "u-count",
      input: { step: 7, total: 42 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "loop_z_last",
            type: "core.loop",
            typeVersion: 1,
            params: { workflowId: "step_carry", mode: "count", count: 0, outputMode: "last" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(zeroLast.status, "completed");
    assert.deepEqual(zeroLast.finalOutput, { loop_z_last: { step: 7, total: 42 } });

    const zeroAllSkip = await engine.runFlow({
      userId: "u-count",
      input: { step: 7, total: 42 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "loop_z_all",
            type: "core.loop",
            typeVersion: 1,
            params: { workflowId: "step_carry", mode: "count", count: 0, outputMode: "all" },
          },
          { id: "after", type: "core.text", typeVersion: 1, params: { text: "skipped" } },
        ],
        connections: {
          loop_z_all: { main: [[{ node: "after", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(zeroAllSkip.status, "completed");
    assert.equal(zeroAllSkip.nodeSummaries.after.status, "skipped");
    assert.deepEqual(zeroAllSkip.finalOutput, {});

    const zeroAllAlways = await engine.runFlow({
      userId: "u-count",
      input: { step: 7, total: 42 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "loop_z_always",
            type: "core.loop",
            typeVersion: 1,
            alwaysOutputData: true,
            params: { workflowId: "step_carry", mode: "count", count: 0, outputMode: "all" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(zeroAllAlways.status, "completed");
    assert.deepEqual(zeroAllAlways.finalOutput, { loop_z_always: {} });
  });

  it('supports mode: "while" (0 runs if false, $json.n < $trigger.limit, exact final-iteration convergence, onMaxIterations return vs error)', async () => {
    const incFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "inc",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [{ name: "n", value: "{{ $json.n + 1 }}" }],
          },
        },
      ],
      connections: {},
    };
    const loader = createInMemoryFlowLoader({ inc_sub: { flow: incFlow, trust: "user" } });
    const { engine } = createTestFlowEngine({ flowLoader: loader });

    // 1. Initially false -> runs 0 times and returns initial state
    const zeroRuns = await engine.runFlow({
      userId: "u-while",
      input: { n: 10, limit: 3 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "w_zero",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "inc_sub",
              mode: "while",
              conditions: [{ leftValue: "{{ $json.n }}", operator: "lt", rightValue: "{{ $trigger.limit }}" }],
              maxIterations: 5,
              onMaxIterations: "error",
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(zeroRuns.status, "completed");
    assert.deepEqual(zeroRuns.finalOutput, { w_zero: { n: 10, limit: 3 } });

    // 2. Exact convergence on final maxIterations (n=0->3 with maxIterations=3) MUST NOT throw FLOW_LOOP_MAX_ITERATIONS!
    const exactConv = await engine.runFlow({
      userId: "u-while",
      input: { n: 0, limit: 3 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "w_exact",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "inc_sub",
              mode: "while",
              conditions: [{ leftValue: "{{ $json.n }}", operator: "lt", rightValue: "{{ $trigger.limit }}" }],
              maxIterations: 3,
              onMaxIterations: "error",
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(exactConv.status, "completed");
    assert.deepEqual(exactConv.finalOutput, { w_exact: { n: 3 } });

    // 3. Non-convergence under onMaxIterations: "error" -> FLOW_LOOP_MAX_ITERATIONS (422 permanent)
    const nonConvErr = await engine.runFlow({
      userId: "u-while",
      input: { n: 0, limit: 10 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "w_fail",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "inc_sub",
              mode: "while",
              conditions: [{ leftValue: "{{ $json.n }}", operator: "lt", rightValue: "{{ $trigger.limit }}" }],
              maxIterations: 3,
              onMaxIterations: "error",
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(nonConvErr.status, "failed");
    assert.equal(nonConvErr.errorSummary.code, "FLOW_LOOP_MAX_ITERATIONS");
    assert.equal(nonConvErr.errorSummary.kind, "permanent");
    assert.equal(nonConvErr.errorSummary.nodeId, "w_fail");

    // 4. Non-convergence under onMaxIterations: "return" -> returns state at maxIterations cleanly
    const nonConvRet = await engine.runFlow({
      userId: "u-while",
      input: { n: 0, limit: 10 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "w_ret",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "inc_sub",
              mode: "while",
              conditions: [{ leftValue: "{{ $json.n }}", operator: "lt", rightValue: "{{ $trigger.limit }}" }],
              maxIterations: 3,
              onMaxIterations: "return",
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(nonConvRet.status, "completed");
    assert.deepEqual(nonConvRet.finalOutput, { w_ret: { n: 3 } });
  });

  it('supports mode: "until" quality retry loop (5->7->9 stops at iter 3), onMaxIterations return vs error, $itemIndex, and combinator: "or"', async () => {
    // Realistic generate -> evaluate -> refine body: score += 2 (3->5->7->9), attempt += 1
    const refineFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "eval_refine",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [
              { name: "score", value: "{{ $json.score + 2 }}" },
              { name: "attempt", value: "{{ $json.attempt + 1 }}" },
              { name: "draft", value: "v{{ $json.attempt + 1 }}:{{ $json.topic }}" },
              { name: "topic", value: "{{ $json.topic }}" },
            ],
          },
        },
      ],
      connections: {},
    };
    const loader = createInMemoryFlowLoader({ refine_sub: { flow: refineFlow, trust: "user" } });
    const { engine } = createTestFlowEngine({ flowLoader: loader });

    // 1. Quality loop: starts score=3 -> iter1:5 -> iter2:7 -> iter3:9 (>=8!) -> stops at iteration 3
    const untilPass = await engine.runFlow({
      userId: "u-until",
      input: { score: 3, attempt: 0, topic: "cyberpunk" },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "quality_loop",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "refine_sub",
              mode: "until",
              conditions: [{ leftValue: "{{ $json.score }}", operator: "gte", rightValue: 8 }],
              maxIterations: 5,
              onMaxIterations: "error",
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(untilPass.status, "completed");
    assert.deepEqual(untilPass.finalOutput, {
      quality_loop: { score: 9, attempt: 3, draft: "v3:cyberpunk", topic: "cyberpunk" },
    });

    // 2. Non-convergence under onMaxIterations: "error" vs "return"
    const untilErr = await engine.runFlow({
      userId: "u-until",
      input: { score: 0, attempt: 0, topic: "art" },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "u_fail",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "refine_sub",
              mode: "until",
              conditions: [{ leftValue: "{{ $json.score }}", operator: "gte", rightValue: 20 }],
              maxIterations: 3,
              onMaxIterations: "error",
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(untilErr.status, "failed");
    assert.equal(untilErr.errorSummary.code, "FLOW_LOOP_MAX_ITERATIONS");

    const untilRet = await engine.runFlow({
      userId: "u-until",
      input: { score: 0, attempt: 0, topic: "art" },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "u_ret",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "refine_sub",
              mode: "until",
              conditions: [{ leftValue: "{{ $json.score }}", operator: "gte", rightValue: 20 }],
              maxIterations: 3,
              onMaxIterations: "return",
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(untilRet.status, "completed");
    assert.equal(untilRet.finalOutput.u_ret.attempt, 3);
    assert.equal(untilRet.finalOutput.u_ret.score, 6);

    // 3. $itemIndex inside conditions + combinator: "or" (stops when score >= 100 OR $itemIndex >= 1 -> iteration 2!)
    const orIndexRes = await engine.runFlow({
      userId: "u-until",
      input: { score: 0, attempt: 0, topic: "or-test" },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "u_or",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "refine_sub",
              mode: "until",
              combinator: "or",
              conditions: [
                { leftValue: "{{ $json.score }}", operator: "gte", rightValue: 100 },
                { leftValue: "{{ $itemIndex }}", operator: "gte", rightValue: 1 },
              ],
              maxIterations: 5,
              onMaxIterations: "error",
            },
          },
        ],
        connections: {},
      },
    });
    assert.equal(orIndexRes.status, "completed");
    assert.equal(orIndexRes.finalOutput.u_or.attempt, 2);
  });

  it("handles early-empty iterations cleanly under outputMode last and all", async () => {
    // Drops item on step === 3
    const dropOn3Flow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "inc",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments: [{ name: "step", value: "{{ $json.step + 1 }}" }] },
        },
        {
          id: "filt",
          type: "core.filter",
          typeVersion: 1,
          params: { conditions: [{ leftValue: "{{ $json.step }}", operator: "lt", rightValue: 3 }] },
        },
      ],
      connections: {
        inc: { main: [[{ node: "filt", type: "main", index: 0 }]] },
      },
    };
    const loader = createInMemoryFlowLoader({ drop_on_3: { flow: dropOn3Flow, trust: "user" } });
    const { engine } = createTestFlowEngine({ flowLoader: loader });

    // Under outputMode: "last" -> emits 0 items & skips downstream
    const lastEmpty = await engine.runFlow({
      userId: "u-empty",
      input: { step: 0 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "loop_empty",
            type: "core.loop",
            typeVersion: 1,
            params: { workflowId: "drop_on_3", mode: "count", count: 5, outputMode: "last" },
          },
          { id: "after", type: "core.text", typeVersion: 1, params: { text: "never" } },
        ],
        connections: {
          loop_empty: { main: [[{ node: "after", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(lastEmpty.status, "completed");
    assert.equal(lastEmpty.nodeSummaries.after.status, "skipped");
    assert.deepEqual(lastEmpty.finalOutput, {});

    // Under outputMode: "all" -> returns iterations 1 & 2 collected before empty stop
    const allEmpty = await engine.runFlow({
      userId: "u-empty",
      input: { step: 0 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "loop_empty",
            type: "core.loop",
            typeVersion: 1,
            params: { workflowId: "drop_on_3", mode: "count", count: 5, outputMode: "all" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(allEmpty.status, "completed");
    assert.deepEqual(allEmpty.finalOutput.loop_empty, [{ step: 1 }, { step: 2 }]);
  });

  it("supports per-item looping, executeOnce, zero-item upstream, onError matrix, output cap, shared 200-step budget, and unrecoverable timeout", async () => {
    const clock = createFakeClock();

    const addTenFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "add",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments: [{ name: "v", value: "{{ $json.v + 10 }}" }] },
        },
      ],
      connections: {},
    };

    const failBodyFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "stop",
          type: "core.stop_and_error",
          typeVersion: 1,
          params: { errorType: "errorMessage", errorMessage: "body boom" },
        },
      ],
      connections: {},
    };

    const emit300Flow = {
      schemaVersion: 1,
      nodes: [{ id: "e", type: "test.emit_count", typeVersion: 1, params: { count: 300 } }],
      connections: {},
    };

    const tenNodeFlow = {
      schemaVersion: 1,
      nodes: Array.from({ length: 10 }, (_, i) => ({
        id: `n_${i}`,
        type: "core.text",
        typeVersion: 1,
        params: { text: `step-${i}` },
      })),
      connections: Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [`n_${i}`, { main: [[{ node: `n_${i + 1}`, type: "main", index: 0 }]] }])
      ),
    };

    const slowTickFlow = {
      schemaVersion: 1,
      settings: { timeoutSeconds: 60 },
      nodes: [
        { id: "t1", type: "test.clock_step", typeVersion: 1, params: { advanceMs: 1500 } },
        { id: "t2", type: "core.text", typeVersion: 1, params: { text: "after" } },
      ],
      connections: {
        t1: { main: [[{ node: "t2", type: "main", index: 0 }]] },
      },
    };

    const loader = createInMemoryFlowLoader({
      add_ten: { flow: addTenFlow, trust: "user" },
      fail_body: { flow: failBodyFlow, trust: "user" },
      emit_300: { flow: emit300Flow, trust: "user" },
      ten_nodes: { flow: tenNodeFlow, trust: "user" },
      slow_tick: { flow: slowTickFlow, trust: "user" },
    });

    const { engine } = createTestFlowEngine({
      clock,
      flowLoader: loader,
      extraNodes: [createEmitCountNode(), createClockStepNode(clock)],
    });

    // 1. Per-item looping: core.split_out -> core.loop (count: 2) -> core.aggregate
    const perItemRes = await engine.runFlow({
      userId: "u-per",
      input: { rows: [{ v: 1 }, { v: 2 }, { v: 3 }] },
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "rows" } },
          { id: "lp", type: "core.loop", typeVersion: 1, params: { workflowId: "add_ten", mode: "count", count: 2 } },
          {
            id: "agg",
            type: "core.aggregate",
            typeVersion: 1,
            params: {
              aggregate: "aggregateIndividualFields",
              fieldsToAggregate: [{ fieldToAggregate: "v", renameField: true, outputFieldName: "vals" }],
            },
          },
        ],
        connections: {
          split: { main: [[{ node: "lp", type: "main", index: 0 }]] },
          lp: { main: [[{ node: "agg", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(perItemRes.status, "completed");
    assert.deepEqual(perItemRes.finalOutput, { agg: { vals: [21, 22, 23] } });

    // 2. executeOnce: true runs only item 0
    const execOnceRes = await engine.runFlow({
      userId: "u-per",
      input: { rows: [{ v: 5 }, { v: 99 }] },
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "rows" } },
          {
            id: "lp",
            type: "core.loop",
            typeVersion: 1,
            executeOnce: true,
            params: { workflowId: "add_ten", mode: "count", count: 2 },
          },
        ],
        connections: {
          split: { main: [[{ node: "lp", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(execOnceRes.status, "completed");
    assert.deepEqual(execOnceRes.finalOutput, { lp: { v: 25 } });

    // 3. Zero-item upstream (core.filter drops all items -> 0 iterations, 0 errors)
    const zeroUpRes = await engine.runFlow({
      userId: "u-per",
      input: { keep: "no" },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "filt",
            type: "core.filter",
            typeVersion: 1,
            params: { conditions: [{ leftValue: "{{ $json.keep }}", operator: "equals", rightValue: "yes" }] },
          },
          {
            id: "lp",
            type: "core.loop",
            typeVersion: 1,
            params: {
              workflowId: "fail_body",
              mode: "count",
              count: 3,
              workflowInputs: { x: "{{ $json.missing }}" },
            },
          },
        ],
        connections: {
          filt: { main: [[{ node: "lp", type: "main", index: 0 }]] },
        },
      },
    });
    assert.equal(zeroUpRes.status, "completed");
    assert.equal(zeroUpRes.nodeSummaries.lp.status, "skipped");

    // 4. onError matrix: stopWorkflow, continueRegularOutput, continueErrorOutput
    const onErrStop = await engine.runFlow({
      userId: "u-per",
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "lp", type: "core.loop", typeVersion: 1, onError: "stopWorkflow", params: { workflowId: "fail_body", mode: "count", count: 2 } },
        ],
        connections: {},
      },
    });
    assert.equal(onErrStop.status, "failed");
    assert.equal(onErrStop.errorSummary.code, "FLOW_SUBFLOW_FAILED");

    const onErrReg = await engine.runFlow({
      userId: "u-per",
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "lp", type: "core.loop", typeVersion: 1, onError: "continueRegularOutput", params: { workflowId: "fail_body", mode: "count", count: 2 } },
        ],
        connections: {},
      },
    });
    assert.equal(onErrReg.status, "completed");
    assert.equal(onErrReg.finalOutput.lp.error.code, "FLOW_SUBFLOW_FAILED");

    const onErrPort = await engine.runFlow({
      userId: "u-per",
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "lp", type: "core.loop", typeVersion: 1, onError: "continueErrorOutput", params: { workflowId: "fail_body", mode: "count", count: 2 } },
          { id: "ok_b", type: "core.text", typeVersion: 1, params: { text: "ok" } },
          { id: "err_b", type: "core.set", typeVersion: 1, params: { mode: "manual", assignments: [{ name: "code", value: "{{ $json.error.code }}" }] } },
        ],
        connections: {
          lp: {
            main: [
              [{ node: "ok_b", type: "main", index: 0 }],
              [{ node: "err_b", type: "main", index: 0 }],
            ],
          },
        },
      },
    });
    assert.equal(onErrPort.status, "completed");
    assert.equal(onErrPort.nodeSummaries.ok_b.status, "skipped");
    assert.deepEqual(onErrPort.finalOutput, { err_b: { code: "FLOW_SUBFLOW_FAILED" } });

    // 5. Output cap > 1,000 under outputMode: "all" (4 iterations x 300 = 1200 -> FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED even under continueRegularOutput!)
    const capRes = await engine.runFlow({
      userId: "u-per",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "lp_cap",
            type: "core.loop",
            typeVersion: 1,
            onError: "continueRegularOutput",
            params: { workflowId: "emit_300", mode: "count", count: 4, outputMode: "all" },
          },
        ],
        connections: {},
      },
    });
    assert.equal(capRes.status, "failed");
    assert.equal(capRes.errorSummary.code, "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED");

    // 6. Shared 200-step budget (25 iterations x 10 nodes = 250 > 200 -> FLOW_EXECUTION_BUDGET_EXCEEDED unrecoverable!)
    const budgetRes = await engine.runFlow({
      userId: "u-per",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "lp_budget",
            type: "core.loop",
            typeVersion: 1,
            onError: "continueRegularOutput",
            params: { workflowId: "ten_nodes", mode: "count", count: 25, maxIterations: 30 },
          },
        ],
        connections: {},
      },
    });
    assert.equal(budgetRes.status, "failed");
    assert.equal(budgetRes.errorSummary.code, "FLOW_EXECUTION_BUDGET_EXCEEDED");

    // 7. Parent timeout unrecoverable -> FLOW_RUN_TIMEOUT bypasses onError
    const timeoutRes = await engine.runFlow({
      userId: "u-per",
      flow: {
        schemaVersion: 1,
        settings: { timeoutSeconds: 1 },
        nodes: [
          {
            id: "lp_timeout",
            type: "core.loop",
            typeVersion: 1,
            onError: "continueRegularOutput",
            params: { workflowId: "slow_tick", mode: "count", count: 3 },
          },
        ],
        connections: {},
      },
    });
    assert.equal(timeoutRes.status, "failed");
    assert.equal(timeoutRes.errorSummary.code, "FLOW_RUN_TIMEOUT");
  });

  it("runs queued DB-free BullMQ loop with snapshot pinning, inline parameter source (object & JSON string), and platform System Node trust isolation", async () => {
    const platformSaveStep = {
      schemaVersion: 1,
      nodes: [
        {
          id: "save_step",
          type: "workspace.save_media",
          typeVersion: 1,
          params: {
            url: "{{ $trigger.url }}",
            projectId: "{{ $trigger.projectId }}",
          },
        },
        {
          id: "carry",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [
              { name: "url", value: "{{ $trigger.url }}" },
              { name: "projectId", value: "{{ $trigger.projectId }}" },
              { name: "savedCount", value: "{{ $trigger.savedCount + 1 }}" },
              { name: "lastMediaId", value: '{{ $node["save_step"].json.mediaId }}' },
            ],
          },
        },
      ],
      connections: {
        save_step: { main: [[{ node: "carry", type: "main", index: 0 }]] },
      },
    };

    const loader = createInMemoryFlowLoader({
      pinned_body: { flow: makeStepCarryFlow(), trust: "user" },
      platform_loop_body: { flow: platformSaveStep, trust: "platform" },
    });

    const { engine, queue, workspace } = createTestFlowEngine({ flowLoader: loader });

    // 1. Queued addJob preloads ONCE, mutate/delete backing store, drain with ZERO worker loader calls across 5 iterations
    const jobRes = await engine.addJob({
      userId: "u-queue",
      input: { step: 0, total: 0 },
      flow: {
        schemaVersion: 1,
        nodes: [
          { id: "loop_q", type: "core.loop", typeVersion: 1, params: { workflowId: "pinned_body", mode: "count", count: 5 } },
        ],
        connections: {},
      },
    });
    assert.equal(loader.getCallCount("pinned_body"), 1);
    const callsAfterEnqueue = loader.getTotalCalls();

    loader.set("pinned_body", { flow: { schemaVersion: 1, nodes: [{ id: "x", type: "core.text", typeVersion: 1, params: { text: "mutated" } }], connections: {} }, trust: "user" });
    loader.delete("pinned_body");

    const worker = await engine.consumeJobs();
    try {
      await queue.drain();
      assert.equal(loader.getTotalCalls(), callsAfterEnqueue);

      const run = await engine.getRun({ userId: "u-queue", runId: jobRes.runId });
      assert.equal(run.status, "completed");
      assert.deepEqual(run.finalOutput, { loop_q: { step: 5, total: 15 } });
      assert.deepEqual(Object.keys(run.nodeSummaries), ["loop_q"]);
    } finally {
      await worker.stop();
    }

    // 2. Inline source: "parameter" (object & JSON string) works cleanly, including workspace.save_media directly
    for (const wfParam of [makeStepCarryFlow(), JSON.stringify(makeStepCarryFlow())]) {
      const inlineRes = await engine.runFlow({
        userId: "u-inline",
        input: { step: 0, total: 0 },
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "lp_inline",
              type: "core.loop",
              typeVersion: 1,
              params: { source: "parameter", workflowJson: wfParam, mode: "count", count: 3 },
            },
          ],
          connections: {},
        },
      });
      assert.equal(inlineRes.status, "completed");
      assert.deepEqual(inlineRes.finalOutput, { lp_inline: { step: 3, total: 6 } });
    }

    const inlineWorkspaceValid = await engine.validateFlow({
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "lp_inline_ws",
            type: "core.loop",
            typeVersion: 1,
            params: { source: "parameter", workflowJson: platformSaveStep, mode: "count", count: 1 },
          },
        ],
        connections: {},
      },
    });
    assert.equal(inlineWorkspaceValid.valid, true);

    // 3. Saved Sub-Flow with workspace.save_media succeeds directly without allowSystemNodes
    const platRes = await engine.runFlow({
      userId: "u-plat",
      input: { url: "https://cdn.example.com/frame.png", projectId: "proj-9", savedCount: 0 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "lp_plat",
            type: "core.loop",
            typeVersion: 1,
            params: { workflowId: "platform_loop_body", mode: "count", count: 2 },
          },
        ],
        connections: {},
      },
    });
    assert.equal(platRes.status, "completed");
    assert.equal(workspace.calls.length, 2);
    assert.equal(platRes.finalOutput.lp_plat.savedCount, 2);
    assert.equal(platRes.finalOutput.lp_plat.lastMediaId, "saved-media-2");
  });

  it("evaluates {{ $now }} inside core.loop while conditions using the injected clock across iterations (M8)", async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const fakeClock = createFakeClock(startMs);

    const stepClockBody = {
      schemaVersion: 1,
      nodes: [
        {
          id: "tick",
          type: "test.clock_step",
          typeVersion: 1,
          params: { advanceMs: 1_000 },
        },
        {
          id: "record",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [
              { name: "step", value: "{{ $trigger.step + 1 }}" },
              { name: "seenNow", value: "{{ $now }}" },
            ],
          },
        },
      ],
      connections: {
        tick: { main: [[{ node: "record", type: "main", index: 0 }]] },
      },
    };

    const { engine } = createTestFlowEngine({
      clock: fakeClock,
      extraNodes: [createClockStepNode(fakeClock)],
    });

    const res = await engine.runFlow({
      userId: "u-clock",
      input: { step: 0 },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "lp_clock",
            type: "core.loop",
            typeVersion: 1,
            params: {
              source: "parameter",
              workflowJson: stepClockBody,
              mode: "while",
              conditions: [
                {
                  leftValue: "{{ $now }}",
                  operator: "notEquals",
                  rightValue: "2026-01-01T00:00:03.000Z",
                },
              ],
              maxIterations: 10,
              outputMode: "all",
              onMaxIterations: "error",
            },
          },
        ],
        connections: {},
      },
    });

    assert.equal(res.status, "completed");
    assert.deepEqual(res.finalOutput.lp_clock, [
      { step: 1, seenNow: "2026-01-01T00:00:01.000Z" },
      { step: 2, seenNow: "2026-01-01T00:00:02.000Z" },
      { step: 3, seenNow: "2026-01-01T00:00:03.000Z" },
    ]);
  });
});
