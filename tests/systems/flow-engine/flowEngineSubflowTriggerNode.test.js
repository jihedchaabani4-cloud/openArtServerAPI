/**
 * System 7 (`flow-engine`) — `core.subflow_trigger@1` (n8n Execute Sub-workflow Trigger)
 * Boundary & Contract Tests (Rule R20 — imports ONLY `#flow-engine/tools`, `node:*`, and `tests/helpers/*`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FlowValidationError } from "#flow-engine/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

function makeTriggerFlow(triggerParams = {}, downstreamNodes = [], extraConnections = {}) {
  const triggerNode = {
    id: "in_trigger",
    type: "core.subflow_trigger",
    typeVersion: 1,
    params: triggerParams,
  };
  return {
    schemaVersion: 1,
    nodes: [triggerNode, ...downstreamNodes],
    connections: extraConnections,
  };
}

describe("System 7: Flow Engine — core.subflow_trigger@1 (n8n Execute Sub-workflow Trigger)", () => {
  it("exposes exact n8n Execute Sub-workflow Trigger metadata in public listNodeTypes()", async () => {
    const { engine } = createTestFlowEngine();
    const nodes = await engine.listNodeTypes();
    const trigger = nodes.find((n) => n.name === "core.subflow_trigger");

    assert.ok(trigger, "core.subflow_trigger must be exposed in public listNodeTypes()");
    assert.equal(trigger.version, 1);
    assert.equal(trigger.layer, "base");
    assert.equal(trigger.displayName, "When Executed by Another Workflow");
    assert.deepEqual(trigger.inputs, []);
    assert.equal(trigger.outputs.length, 1);
    assert.equal(trigger.outputs[0].key, "main");

    const sourceProp = trigger.properties.find((p) => p.key === "inputSource");
    assert.deepEqual(
      sourceProp.options.map((o) => o.value),
      ["workflowInputs", "jsonExample", "passthrough"]
    );
  });

  it("enforces trigger graph & static schema invariants at validateFlow() and saveFlow() time", async () => {
    const { engine } = createTestFlowEngine();

    // 1. Incoming connection to trigger node is forbidden
    await assert.rejects(
      () =>
        engine.validateFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_prev", type: "core.text", typeVersion: 1, params: { text: "hi" } },
              { id: "in_trigger", type: "core.subflow_trigger", typeVersion: 1, params: {} },
            ],
            connections: {
              n_prev: { main: [[{ node: "in_trigger", type: "main", index: 0 }]] },
            },
          },
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_INPUT_PORT"
    );

    // 2. At most one core.subflow_trigger per flow
    await assert.rejects(
      () =>
        engine.validateFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "t1", type: "core.subflow_trigger", typeVersion: 1, params: {} },
              { id: "t2", type: "core.subflow_trigger", typeVersion: 1, params: {} },
            ],
            connections: {},
          },
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_DUPLICATE_TRIGGER"
    );

    // 3. Invalid static params rejected before execution or persistence
    const badParamCases = [
      { inputSource: "{{ $trigger.mode }}" },
      { inputSource: "unknown_mode" },
      { inputSource: "passthrough", workflowInputs: [{ name: "a", type: "string" }] },
      { inputSource: "passthrough", jsonExample: { a: "x" } },
      { inputSource: "workflowInputs" },
      { inputSource: "workflowInputs", workflowInputs: [] },
      {
        inputSource: "workflowInputs",
        workflowInputs: [{ name: "a", type: "string" }],
        jsonExample: { a: "x" },
      },
      {
        inputSource: "workflowInputs",
        workflowInputs: [
          { name: "dup", type: "string" },
          { name: "dup", type: "number" },
        ],
      },
      {
        inputSource: "workflowInputs",
        workflowInputs: [{ name: "   ", type: "string" }],
      },
      {
        inputSource: "workflowInputs",
        workflowInputs: [{ name: " lead", type: "string" }],
      },
      {
        inputSource: "workflowInputs",
        workflowInputs: [{ name: "__proto__", type: "string" }],
      },
      {
        inputSource: "workflowInputs",
        workflowInputs: [{ name: "constructor", type: "string" }],
      },
      {
        inputSource: "workflowInputs",
        workflowInputs: [{ name: "duration", type: "number", default: "6" }],
      },
      {
        inputSource: "workflowInputs",
        workflowInputs: [{ name: "cfg", type: "object", default: [1, 2] }],
      },
      {
        inputSource: "workflowInputs",
        workflowInputs: [{ name: "n", type: "number", default: Number.NaN }],
      },
      { inputSource: "jsonExample" },
      { inputSource: "jsonExample", jsonExample: "{}" },
      { inputSource: "jsonExample", jsonExample: "not-json" },
      { inputSource: "jsonExample", jsonExample: "[1, 2, 3]" },
      { inputSource: "jsonExample", jsonExample: '{"__proto__": {"polluted": true}}' },
      { inputSource: "jsonExample", jsonExample: JSON.stringify({ huge: "x".repeat(40_000) }) },
      { inputSource: "passthrough", unknownExtraParam: true },
    ];

    for (const badParams of badParamCases) {
      await assert.rejects(
        () => engine.validateFlow({ flow: makeTriggerFlow(badParams) }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID",
        `Expected FLOW_NODE_PARAMS_INVALID for params: ${JSON.stringify(badParams)}`
      );
    }

    // saveFlow also rejects invalid trigger definitions before persistence
    await assert.rejects(
      () =>
        engine.saveFlow({
          userId: "u-1",
          name: "Bad Trigger",
          flow: makeTriggerFlow({
            inputSource: "workflowInputs",
            workflowInputs: [{ name: "count", type: "number", default: "nope" }],
          }),
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_NODE_PARAMS_INVALID"
    );
  });

  it("supports inputSource: passthrough (Accept all data) verbatim without stripping fields", async () => {
    const { engine } = createTestFlowEngine();
    const res = await engine.runFlow({
      flow: makeTriggerFlow({ inputSource: "passthrough" }),
      input: { prompt: "hello", extra: 42, nested: { ok: true } },
    });

    assert.equal(res.status, "completed");
    assert.deepEqual(res.finalOutput.in_trigger, {
      prompt: "hello",
      extra: 42,
      nested: { ok: true },
    });
  });

  it("validates all 6 types, applies defaults, strips extra keys, and blocks prototype keys in workflowInputs mode", async () => {
    const { engine } = createTestFlowEngine();
    const typedFlow = makeTriggerFlow(
      {
        inputSource: "workflowInputs",
        workflowInputs: [
          { name: "prompt", type: "string", required: true, description: "Main prompt" },
          { name: "duration", type: "number", default: 6 },
          { name: "hd", type: "boolean", default: false },
          { name: "tags", type: "array", default: ["cinema"] },
          { name: "meta", type: "object", default: { fps: 24 } },
          { name: "custom", type: "any", required: false },
          { name: "optionalNote", type: "string", required: false },
        ],
      },
      [
        {
          id: "format",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [
              { name: "summary", value: "{{ $json.prompt }}:{{ $json.duration }}:{{ $json.hd }}" },
              { name: "tagCount", value: "{{ $json.tags.length }}" },
              { name: "fps", value: "{{ $json.meta.fps }}" },
              { name: "note", value: "{{ $ifEmpty($json.optionalNote, 'NONE') }}" },
              { name: "leaked", value: "{{ $ifEmpty($json.undeclaredExtra, 'BLOCKED') }}" },
            ],
          },
        },
      ],
      {
        in_trigger: { main: [[{ node: "format", type: "main", index: 0 }]] },
      }
    );

    const ok = await engine.runFlow({
      flow: typedFlow,
      input: {
        prompt: "Neon Tokyo",
        custom: { anyVal: 123 },
        undeclaredExtra: "SHOULD_BE_STRIPPED",
      },
    });
    assert.equal(ok.status, "completed");
    assert.deepEqual(ok.finalOutput.format, {
      summary: "Neon Tokyo:6:false",
      tagCount: 1,
      fps: 24,
      note: "NONE",
      leaked: "BLOCKED",
    });

    // Missing required field fails cleanly with FLOW_SUBFLOW_INPUT_INVALID
    const missing = await engine.runFlow({
      flow: typedFlow,
      input: { duration: 8 },
    });
    assert.equal(missing.status, "failed");
    assert.equal(missing.errorSummary.code, "FLOW_SUBFLOW_INPUT_INVALID");
    assert.match(missing.errorSummary.message, /"prompt" is required/);

    // Wrong type fails cleanly with FLOW_SUBFLOW_INPUT_INVALID
    const wrongType = await engine.runFlow({
      flow: typedFlow,
      input: { prompt: "ok", duration: "6" },
    });
    assert.equal(wrongType.status, "failed");
    assert.equal(wrongType.errorSummary.code, "FLOW_SUBFLOW_INPUT_INVALID");
    assert.match(wrongType.errorSummary.message, /"duration" expected type "number"/);

    // Array rejected when type is "object"
    const arrayAsObject = await engine.runFlow({
      flow: typedFlow,
      input: { prompt: "ok", meta: [1, 2] },
    });
    assert.equal(arrayAsObject.status, "failed");
    assert.equal(arrayAsObject.errorSummary.code, "FLOW_SUBFLOW_INPUT_INVALID");
    assert.match(arrayAsObject.errorSummary.message, /"meta" expected type "object"/);

    // Inherited Object.prototype property (e.g. "toString") MUST NOT satisfy a required field
    const protoFieldFlow = makeTriggerFlow({
      inputSource: "workflowInputs",
      workflowInputs: [{ name: "toString", type: "any", required: true }],
    });
    const protoRes = await engine.runFlow({ flow: protoFieldFlow, input: {} });
    assert.equal(protoRes.status, "failed");
    assert.equal(protoRes.errorSummary.code, "FLOW_SUBFLOW_INPUT_INVALID");
    assert.match(protoRes.errorSummary.message, /"toString" is required/);
  });

  it("infers top-level schema in jsonExample mode without injecting placeholder strings as defaults", async () => {
    const { engine } = createTestFlowEngine();
    const exampleFlow = makeTriggerFlow({
      inputSource: "jsonExample",
      jsonExample: JSON.stringify({
        prompt: "example sunset",
        duration: 6,
        hd: true,
        tags: ["a"],
        meta: { fps: 24 },
        optionalAny: null,
      }),
    });

    const ok = await engine.runFlow({
      flow: exampleFlow,
      input: {
        prompt: "real input",
        duration: 8,
        hd: false,
        tags: ["x", "y"],
        meta: { fps: 30 },
        extraNoise: "stripped",
      },
    });
    assert.equal(ok.status, "completed");
    assert.deepEqual(ok.finalOutput.in_trigger, {
      prompt: "real input",
      duration: 8,
      hd: false,
      tags: ["x", "y"],
      meta: { fps: 30 },
    });

    // Omitting non-null example field rejects instead of substituting "example sunset"
    const missing = await engine.runFlow({
      flow: exampleFlow,
      input: { duration: 8, hd: false, tags: [], meta: {} },
    });
    assert.equal(missing.status, "failed");
    assert.equal(missing.errorSummary.code, "FLOW_SUBFLOW_INPUT_INVALID");
    assert.match(missing.errorSummary.message, /"prompt" is required/);

    // Wrong type for inferred field rejects
    const badType = await engine.runFlow({
      flow: exampleFlow,
      input: { prompt: "real", duration: "eight", hd: false, tags: [], meta: {} },
    });
    assert.equal(badType.status, "failed");
    assert.equal(badType.errorSummary.code, "FLOW_SUBFLOW_INPUT_INVALID");
    assert.match(badType.errorSummary.message, /"duration" expected type "number"/);
  });

  it("surfaces inputContract on saveFlow/updateFlow/getFlow and enforces it end-to-end via core.execute_flow (platform trust + continueErrorOutput) and core.loop", async () => {
    const { engine, workspace } = createTestFlowEngine();

    // 1. Save a platform-trusted reusable sub-flow with core.subflow_trigger@1 + workspace.save_media@1
    const savedPlat = await engine.saveFlow({
      trust: "platform",
      name: "Platform Save Asset Tool",
      flow: makeTriggerFlow(
        {
          inputSource: "workflowInputs",
          workflowInputs: [
            { name: "projectId", type: "string", required: true },
            { name: "url", type: "string", required: true },
            { name: "displayName", type: "string", default: "Untitled Asset" },
          ],
        },
        [
          {
            id: "internal_platform_save_node",
            type: "workspace.save_media",
            typeVersion: 1,
            params: {
              projectId: "{{ $json.projectId }}",
              url: "{{ $json.url }}",
              displayName: "{{ $json.displayName }}",
            },
          },
        ],
        {
          in_trigger: { main: [[{ node: "internal_platform_save_node", type: "main", index: 0 }]] },
        }
      ),
    });

    assert.deepEqual(savedPlat.inputContract, {
      mode: "workflowInputs",
      fields: [
        { name: "projectId", type: "string", required: true },
        { name: "url", type: "string", required: true },
        { name: "displayName", type: "string", required: false, default: "Untitled Asset" },
      ],
    });

    const fetched = await engine.getFlow({ userId: "u-alice", flowId: savedPlat.flowId });
    assert.deepEqual(fetched.inputContract, savedPlat.inputContract);

    // 2. Caller invokes platform sub-flow in mode: "each" + onError: "continueErrorOutput"
    //    Item 0 succeeds with default displayName; Item 1 fails input contract -> isolated on Error Port 1
    //    with clear caller-facing field message and ZERO leaked internal node IDs.
    const parentFlow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "split",
          type: "core.split_out",
          typeVersion: 1,
          params: { fieldToSplitOut: "batch" },
        },
        {
          id: "call_tool",
          type: "core.execute_flow",
          typeVersion: 1,
          onError: "continueErrorOutput",
          params: {
            source: "database",
            workflowId: savedPlat.flowId,
            mode: "each",
          },
        },
        {
          id: "ok_agg",
          type: "core.aggregate",
          typeVersion: 1,
          params: { aggregate: "aggregateAllItemData", destinationFieldName: "saved" },
        },
        {
          id: "err_agg",
          type: "core.aggregate",
          typeVersion: 1,
          params: { aggregate: "aggregateAllItemData", destinationFieldName: "rejected" },
        },
      ],
      connections: {
        split: { main: [[{ node: "call_tool", type: "main", index: 0 }]] },
        call_tool: {
          main: [
            [{ node: "ok_agg", type: "main", index: 0 }],
            [{ node: "err_agg", type: "main", index: 0 }],
          ],
        },
      },
    };

    const run = await engine.runFlow({
      userId: "u-alice",
      flow: parentFlow,
      input: {
        batch: [
          { projectId: "proj-1", url: "https://cdn.example.com/ok.png" },
          { projectId: "proj-1" }, // missing required url!
        ],
      },
    });

    assert.equal(run.status, "completed");
    assert.equal(workspace.calls.length, 1);
    assert.equal(workspace.calls[0].displayName, "Untitled Asset");
    assert.equal(run.finalOutput.ok_agg.saved.length, 1);
    assert.equal(run.finalOutput.err_agg.rejected.length, 1);
    const errMsg = run.finalOutput.err_agg.rejected[0].error.message;
    assert.match(errMsg, /"url" is required/);
    assert.equal(errMsg.includes("in_trigger"), false, "Must scrub child trigger node ID");
    assert.equal(errMsg.includes("internal_platform_save_node"), false, "Must not leak internal platform node ID");

    // 3. Works inside core.loop@1 across iterations
    const refiner = await engine.saveFlow({
      userId: "u-alice",
      name: "Loop Step With Trigger",
      flow: makeTriggerFlow(
        {
          inputSource: "workflowInputs",
          workflowInputs: [
            { name: "score", type: "number", required: true },
            { name: "stepBoost", type: "number", default: 10 },
          ],
        },
        [
          {
            id: "boost",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [{ name: "score", value: "{{ $json.score + $json.stepBoost }}" }],
            },
          },
        ],
        {
          in_trigger: { main: [[{ node: "boost", type: "main", index: 0 }]] },
        }
      ),
    });

    const loopRun = await engine.runFlow({
      userId: "u-alice",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "refine_loop",
            type: "core.loop",
            typeVersion: 1,
            params: {
              source: "database",
              workflowId: refiner.flowId,
              mode: "until",
              maxIterations: 5,
              outputMode: "last",
              conditions: [{ leftValue: "{{ $json.score }}", operator: "gte", rightValue: 85 }],
            },
          },
        ],
        connections: {},
      },
      input: { score: 65 },
    });

    assert.equal(loopRun.status, "completed");
    assert.equal(loopRun.finalOutput.refine_loop.score, 85);

    // 4. Updating saved flow updates its extracted inputContract (and flow without trigger defaults to passthrough)
    const updated = await engine.updateFlow({
      userId: "u-alice",
      flowId: refiner.flowId,
      flow: {
        schemaVersion: 1,
        nodes: [{ id: "only_text", type: "core.text", typeVersion: 1, params: { text: "plain" } }],
        connections: {},
      },
    });
    assert.deepEqual(updated.inputContract, { mode: "passthrough", fields: [] });
  });

  it("validates every item in a multi-item mode: once sub-flow batch and inline workflowJson sub-flows", async () => {
    const { engine } = createTestFlowEngine();

    const inlineDouble = makeTriggerFlow(
      {
        inputSource: "workflowInputs",
        workflowInputs: [
          { name: "price", type: "number", required: true },
          { name: "multiplier", type: "number", default: 2 },
        ],
      },
      [
        {
          id: "calc",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [{ name: "total", value: "{{ $json.price * $json.multiplier }}" }],
          },
        },
      ],
      {
        in_trigger: { main: [[{ node: "calc", type: "main", index: 0 }]] },
      }
    );

    const batchParent = {
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "rows" } },
        {
          id: "call_once",
          type: "core.execute_flow",
          typeVersion: 1,
          params: { source: "parameter", workflowJson: inlineDouble, mode: "once" },
        },
      ],
      connections: {
        split: { main: [[{ node: "call_once", type: "main", index: 0 }]] },
      },
    };

    const okBatch = await engine.runFlow({
      flow: batchParent,
      input: { rows: [{ price: 10 }, { price: 25, multiplier: 3 }, { price: 50 }] },
    });
    assert.equal(okBatch.status, "completed");
    assert.deepEqual(okBatch.finalOutput.call_once, [
      { total: 20 },
      { total: 75 },
      { total: 100 },
    ]);

    const badBatch = await engine.runFlow({
      flow: batchParent,
      input: { rows: [{ price: 10 }, { price: "bad" }, { price: 50 }] },
    });
    assert.equal(badBatch.status, "failed");
    assert.equal(badBatch.errorSummary.code, "FLOW_SUBFLOW_FAILED");
    assert.match(badBatch.errorSummary.message, /"price" expected type "number"/);
  });

  it("updates $trigger with validated/defaulted trigger fields, strips smuggled keys from $trigger, and prioritizes trigger execution first", async () => {
    const { engine, workspace } = createTestFlowEngine();

    // Even when declared AFTER another root node, core.subflow_trigger@1 runs FIRST,
    // prevents wasted downstream/sibling calls on invalid input, and populates $trigger defaults.
    const flowWithLateTrigger = {
      schemaVersion: 1,
      nodes: [
        {
          id: "early_declared_saver",
          type: "workspace.save_media",
          typeVersion: 1,
          params: {
            projectId: "{{ $trigger.projectId }}",
            url: "{{ $trigger.url }}",
            displayName: "{{ $trigger.displayName }}",
          },
        },
        {
          id: "mid_transform",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [{ name: "replaced", value: "yes" }],
          },
        },
        {
          id: "read_trigger_later",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [
              { name: "durationFromTrigger", value: "{{ $trigger.duration }}" },
              { name: "undeclaredInTrigger", value: "{{ $ifEmpty($trigger.undeclaredExtra, 'BLOCKED') }}" },
            ],
          },
        },
        {
          id: "in_trigger",
          type: "core.subflow_trigger",
          typeVersion: 1,
          params: {
            inputSource: "workflowInputs",
            workflowInputs: [
              { name: "projectId", type: "string", required: true },
              { name: "url", type: "string", required: true },
              { name: "displayName", type: "string", default: "Default Video" },
              { name: "duration", type: "number", default: 6 },
            ],
          },
        },
      ],
      connections: {
        in_trigger: { main: [[{ node: "mid_transform", type: "main", index: 0 }]] },
        mid_transform: { main: [[{ node: "read_trigger_later", type: "main", index: 0 }]] },
      },
    };

    const validation = await engine.validateFlow({
      flow: flowWithLateTrigger,
      allowSystemNodes: true,
    });
    assert.equal(validation.nodeOrder[0], "in_trigger", "Trigger must execute first regardless of declaration order");

    // Invalid input aborts at in_trigger BEFORE early_declared_saver can run!
    const failed = await engine.runFlow({
      userId: "u-alice",
      allowSystemNodes: true,
      flow: flowWithLateTrigger,
      input: { projectId: "proj-1" }, // missing required url
    });
    assert.equal(failed.status, "failed");
    assert.equal(failed.errorSummary.code, "FLOW_SUBFLOW_INPUT_INVALID");
    assert.equal(workspace.calls.length, 0, "Sibling root node must not execute when trigger validation fails");

    // Valid input populates defaults in $trigger and strips undeclaredExtra from $trigger
    const ok = await engine.runFlow({
      userId: "u-alice",
      allowSystemNodes: true,
      flow: flowWithLateTrigger,
      input: {
        projectId: "proj-1",
        url: "https://cdn.example.com/v.mp4",
        undeclaredExtra: "DO_NOT_LEAK",
      },
    });
    assert.equal(ok.status, "completed");
    assert.equal(workspace.calls.length, 1);
    assert.equal(workspace.calls[0].displayName, "Default Video");
    assert.deepEqual(ok.finalOutput.read_trigger_later, {
      durationFromTrigger: 6,
      undeclaredInTrigger: "BLOCKED",
    });
  });

  it("maps workflowInputs across ALL incoming items in core.execute_flow mode: once (n8n parity) and honors executeOnce: true", async () => {
    const { engine } = createTestFlowEngine();

    const batchSubflow = await engine.saveFlow({
      userId: "u-alice",
      name: "Batch Mapper Target",
      flow: makeTriggerFlow(
        {
          inputSource: "workflowInputs",
          workflowInputs: [
            { name: "prompt", type: "string", required: true },
            { name: "idx", type: "number", required: true },
            { name: "duration", type: "number", default: 6 },
          ],
        },
        [
          {
            id: "tag",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [
                { name: "label", value: "{{ $json.idx }}:{{ $json.prompt }}:{{ $json.duration }}" },
              ],
            },
          },
        ],
        {
          in_trigger: { main: [[{ node: "tag", type: "main", index: 0 }]] },
        }
      ),
    });

    const makeParent = (executeOnce = false) => ({
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "scenes" } },
        {
          id: "exec_once",
          type: "core.execute_flow",
          typeVersion: 1,
          ...(executeOnce ? { executeOnce: true } : {}),
          params: {
            source: "database",
            workflowId: batchSubflow.flowId,
            mode: "once",
            workflowInputs: {
              prompt: "{{ $json.raw }}",
              idx: "{{ $itemIndex }}",
            },
          },
        },
      ],
      connections: {
        split: { main: [[{ node: "exec_once", type: "main", index: 0 }]] },
      },
    });

    // mode: "once" + workflowInputs maps ALL 3 items and runs sub-flow ONCE with all 3 mapped items
    const allMapped = await engine.runFlow({
      userId: "u-alice",
      flow: makeParent(false),
      input: { scenes: [{ raw: "A" }, { raw: "B" }, { raw: "C" }] },
    });
    assert.equal(allMapped.status, "completed");
    assert.deepEqual(allMapped.finalOutput.exec_once, [
      { label: "0:A:6" },
      { label: "1:B:6" },
      { label: "2:C:6" },
    ]);

    // executeOnce: true collapses to ONLY item 0 (n8n parity)
    const collapsed = await engine.runFlow({
      userId: "u-alice",
      flow: makeParent(true),
      input: { scenes: [{ raw: "A" }, { raw: "B" }, { raw: "C" }] },
    });
    assert.equal(collapsed.status, "completed");
    assert.deepEqual(collapsed.finalOutput.exec_once, { label: "0:A:6" });

    // Non-object / prototype-polluted mapped batch input fails closed with FLOW_NODE_PARAMS_INVALID
    const badProtoParent = {
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "rows" } },
        {
          id: "exec_once",
          type: "core.execute_flow",
          typeVersion: 1,
          params: {
            source: "database",
            workflowId: batchSubflow.flowId,
            mode: "once",
            workflowInputs: "{{ $json.payload }}",
          },
        },
      ],
      connections: {
        split: { main: [[{ node: "exec_once", type: "main", index: 0 }]] },
      },
    };
    const badProtoRun = await engine.runFlow({
      userId: "u-alice",
      flow: badProtoParent,
      input: {
        rows: [
          { payload: { prompt: "ok", idx: 0 } },
          { payload: JSON.parse('{"__proto__": {"polluted": true}}') },
        ],
      },
    });
    assert.equal(badProtoRun.status, "failed");
    assert.equal(badProtoRun.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    assert.equal(({}).polluted, undefined);
  });

  it("preserves original $trigger when core.subflow_trigger@1 recovers under onError: continueRegularOutput (M2)", async () => {
    const { engine } = createTestFlowEngine();
    const res = await engine.runFlow({
      userId: "u-m2",
      input: { originTag: "kept-trigger-value" },
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "in_trigger",
            type: "core.subflow_trigger",
            typeVersion: 1,
            onError: "continueRegularOutput",
            params: {
              inputSource: "workflowInputs",
              workflowInputs: [{ name: "requiredField", type: "string", required: true }],
            },
          },
          {
            id: "inspect",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [
                { name: "errCode", value: "{{ $json.error.code }}" },
                { name: "triggerStillIntact", value: "{{ $trigger.originTag }}" },
              ],
            },
          },
        ],
        connections: {
          in_trigger: { main: [[{ node: "inspect", type: "main", index: 0 }]] },
        },
      },
    });

    assert.equal(res.status, "completed");
    assert.deepEqual(res.finalOutput.inspect, {
      errCode: "FLOW_SUBFLOW_INPUT_INVALID",
      triggerStillIntact: "kept-trigger-value",
    });
  });
});
