import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as flowEngineTools from "#flow-engine/tools";
import {
  createFlowEngineSystem,
  listNodeTypes,
  validateFlow,
  runFlow,
  addJob,
  getStatus,
  cancelRun,
  consumeJobs,
  getRun,
  listRuns,
  deleteOldRuns,
  saveFlow,
  updateFlow,
  getFlow,
  listFlows,
  deleteFlow,
  FlowEngineError,
  FlowValidationError,
  FlowForbiddenNodeError,
  FlowNotFoundError,
  FlowExecutionError,
  FlowTimeoutError,
  FlowInfrastructureError,
  isFlowEngineError,
  isTransientFlowError,
} from "#flow-engine/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

const EXPECTED_EXPORTS = [
  "FlowEngineError",
  "FlowExecutionError",
  "FlowForbiddenNodeError",
  "FlowInfrastructureError",
  "FlowNotFoundError",
  "FlowTimeoutError",
  "FlowValidationError",
  "addJob",
  "cancelRun",
  "consumeJobs",
  "createFlowEngineSystem",
  "deleteFlow",
  "deleteOldRuns",
  "getFlow",
  "getRun",
  "getStatus",
  "isFlowEngineError",
  "isTransientFlowError",
  "listFlows",
  "listNodeTypes",
  "listRuns",
  "runFlow",
  "saveFlow",
  "updateFlow",
  "validateFlow",
].sort();

function makeTextFlow(text = "Hello Flow Engine", nodeId = "n_text") {
  return {
    schemaVersion: 1,
    settings: { timeoutSeconds: 60 },
    nodes: [
      {
        id: nodeId,
        type: "core.text",
        typeVersion: 1,
        params: { text },
      },
    ],
    connections: {},
  };
}

describe("System 7: Flow Engine (#flow-engine/tools) V1 Tracer Bullet & Contract", () => {
  it("seals #flow-engine/tools to exact ADR-0021 exports with zero internal leaks", () => {
    assert.deepEqual(Object.keys(flowEngineTools).sort(), EXPECTED_EXPORTS);

    for (const forbidden of [
      "FlowExecutor",
      "NodeRegistry",
      "FlowManagerService",
      "RunHistoryService",
      "flowWorker",
      "backendTools",
      "workerTools",
      "historyTools",
      "directTools",
      "startRun",
      "runFlowDirect",
      "runJob",
      "startFlowWorker",
      "stopFlowWorker",
      "router",
      "default",
    ]) {
      assert.equal(flowEngineTools[forbidden], undefined, `Must not export internal symbol "${forbidden}"`);
    }
  });

  it("cold-boots in NODE_ENV=production with empty REDIS_URL performing zero eager I/O and exiting cleanly", () => {
    const script = `
      import * as tools from "#flow-engine/tools";
      const handle = tools.createFlowEngineSystem();
      console.log("RESULT:" + JSON.stringify({
        frozen: Object.isFrozen(handle),
        keys: Object.keys(handle).sort(),
      }));
    `;

    const res = spawnSync(process.execPath, ["--input-type=module"], {
      input: script,
      env: {
        ...process.env,
        NODE_ENV: "production",
        REDIS_URL: "",
        REDIS_HOST: "127.0.0.1",
        REDIS_PORT: "1",
      },
      encoding: "utf8",
      timeout: 8000,
    });

    assert.equal(res.status, 0, `Cold boot subprocess failed (status=${res.status}): ${res.stderr}`);
    const resultLine = res.stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"));
    assert.ok(resultLine, `Missing RESULT line in stdout: ${res.stdout}`);
    const payload = JSON.parse(resultLine.slice("RESULT:".length));
    assert.deepEqual(payload, {
      frozen: true,
      keys: [
        "addJob",
        "cancelRun",
        "consumeJobs",
        "deleteFlow",
        "deleteOldRuns",
        "getFlow",
        "getRun",
        "getStatus",
        "listFlows",
        "listNodeTypes",
        "listRuns",
        "runFlow",
        "saveFlow",
        "updateFlow",
        "validateFlow",
      ],
    });
  });

  it("fails closed on unbound top-level delegators and isolates handles by default (bindDefault: false)", async () => {
    for (const call of [
      () => listNodeTypes(),
      () => validateFlow({ flow: makeTextFlow() }),
      () => runFlow({ flow: makeTextFlow() }),
      () => addJob({ userId: "u-1", flow: makeTextFlow() }),
      () => getStatus({ userId: "u-1", runId: "r-1" }),
      () => cancelRun({ userId: "u-1", runId: "r-1" }),
      () => consumeJobs(),
      () => getRun({ userId: "u-1", runId: "r-1" }),
      () => listRuns({ userId: "u-1" }),
      () => deleteOldRuns({ olderThan: "2026-01-01T00:00:00.000Z" }),
      () => saveFlow({ userId: "u-1", name: "f", flow: makeTextFlow() }),
      () => updateFlow({ userId: "u-1", flowId: "f-1", name: "f2" }),
      () => getFlow({ userId: "u-1", flowId: "f-1" }),
      () => listFlows({ userId: "u-1" }),
      () => deleteFlow({ userId: "u-1", flowId: "f-1" }),
    ]) {
      await assert.rejects(
        call,
        (err) =>
          err instanceof FlowInfrastructureError &&
          err.code === "FLOW_ENGINE_NOT_CONFIGURED" &&
          err.kind === "permanent" &&
          isFlowEngineError(err) &&
          !isTransientFlowError(err)
      );
    }

    const a = createTestFlowEngine();
    const b = createTestFlowEngine();
    assert.notStrictEqual(a.engine, b.engine);
    assert.equal(Object.isFrozen(a.engine), true);

    // Default delegators remain unbound because bindDefault defaults to false
    await assert.rejects(
      () => getStatus({ userId: "u-1", runId: "r-1" }),
      (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_ENGINE_NOT_CONFIGURED"
    );
  });

  it("fails closed when queue, activeRuns, or history ports are explicitly null (zero throwaway RAM production stores)", async () => {
    const bare = createFlowEngineSystem({ queue: null, activeRuns: null, history: null });

    await assert.rejects(
      () => bare.addJob({ userId: "u-1", flow: makeTextFlow() }),
      (err) => err instanceof FlowInfrastructureError && err.kind === "permanent"
    );
    await assert.rejects(
      () => bare.getStatus({ userId: "u-1", runId: "r-1" }),
      (err) => err instanceof FlowInfrastructureError && err.kind === "permanent"
    );
    await assert.rejects(
      () => bare.consumeJobs(),
      (err) => err instanceof FlowInfrastructureError && err.kind === "permanent"
    );

    // Missing history port specifically fails closed with zero dangling live status written
    const partial = createTestFlowEngine({ history: null });
    await assert.rejects(
      () => partial.engine.addJob({ userId: "u-1", flow: makeTextFlow() }),
      (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_HISTORY_PORT_UNAVAILABLE"
    );
    assert.deepEqual(partial.activeRuns.dump(), {});
  });

  it("binds top-level delegators cleanly when bindDefault: true is passed in an isolated subprocess", () => {
    const script = `
      import * as tools from "#flow-engine/tools";
      import { createInMemoryFlowQueue, createInMemoryActiveRunsStore, createInMemoryFlowRunRepository } from "./tests/helpers/flowEngineFakes.js";

      const queue = createInMemoryFlowQueue();
      const activeRuns = createInMemoryActiveRunsStore();
      const history = createInMemoryFlowRunRepository();
      tools.createFlowEngineSystem({ queue, activeRuns, history, bindDefault: true });

      const worker = await tools.consumeJobs(async (job, live) => {
        await live.markRunning();
        const result = await tools.runFlow({
          runId: job.runId,
          userId: job.userId,
          flow: job.snapshot,
          input: job.input,
          allowSystemNodes: job.allowSystemNodes,
          recordHistory: true,
          onNodeStart: (nodeId) => live.markNode(nodeId),
        });
        await live.complete(result);
        return result;
      }, { concurrency: 3 });
      const accepted = await tools.addJob({
        userId: "u-default",
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "bound-ok" } }],
          connections: {},
        },
      });
      await queue.drain();
      const view = await tools.getStatus({ userId: "u-default", runId: accepted.runId });
      await worker.stop();
      console.log("RESULT:" + JSON.stringify({ acceptedStatus: accepted.status, queued: accepted.queued, finalStatus: view.status, text: view.finalOutput.n1.text }));
    `;

    const res = spawnSync(process.execPath, ["--import", "./tests/setup-env.js", "--input-type=module"], {
      input: script,
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(res.status, 0, `bindDefault subprocess failed: ${res.stderr}`);
    const resultLine = res.stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"));
    assert.ok(resultLine, `Missing RESULT line in stdout: ${res.stdout}`);
    const parsed = JSON.parse(resultLine.slice("RESULT:".length));
    assert.deepEqual(parsed, { acceptedStatus: "pending", queued: true, finalStatus: "completed", text: "bound-ok" });
  });

  it("executes a single-node core.text Flow end-to-end (pending -> running -> completed) with race-free live cleanup", async () => {
    let releaseNode;
    let enteredNode;
    const nodeEntered = new Promise((r) => { enteredNode = r; });
    const nodeGate = new Promise((r) => { releaseNode = r; });

    const { engine, queue, activeRuns, history } = createTestFlowEngine({
      extraNodes: [
        {
          description: {
            name: "test.gate",
            version: 1,
            visibility: "public",
            displayName: "Test Gate",
          },
          paramsSchema: {
            safeParse(v) {
              return { success: true, data: v || {} };
            },
          },
          async execute() {
            enteredNode();
            await nodeGate;
            return { kind: "output", outputs: [[{ json: { text: "gated-ok" } }]] };
          },
        },
      ],
    });

    const worker = await engine.consumeJobs(async (job, live) => {
      await live.markRunning();
      const result = await engine.runFlow({
        runId: job.runId,
        userId: job.userId,
        flow: job.snapshot,
        input: job.input,
        allowSystemNodes: job.allowSystemNodes,
        recordHistory: true,
        onNodeStart: (nodeId) => live.markNode(nodeId),
      });
      await live.complete(result);
      return result;
    }, { concurrency: 4 });
    assert.equal(worker.isRunning, true);
    assert.equal(worker.concurrency, 4);

    try {
      // 1. Standard core.text flow returns pending + queued: true immediately before worker executes
      const accepted = await engine.addJob({
        userId: "user-a",
        flow: makeTextFlow("Hello Flow Engine", "n_text"),
        input: { secretPrompt: "must-never-persist" },
      });

      assert.equal(accepted.status, "pending");
      assert.equal(accepted.queued, true);
      assert.equal(accepted.deduplicated, false);
      assert.equal(typeof accepted.runId, "string");
      assert.equal(queue.pendingCount(), 1);

      const pendingView = await engine.getStatus({ userId: "user-a", runId: accepted.runId });
      assert.equal(pendingView.runId, accepted.runId);
      assert.equal(pendingView.userId, "user-a");
      assert.equal(pendingView.status, "pending");
      assert.equal(pendingView.isTerminal, false);
      assert.equal(pendingView.currentNode, null);
      assert.equal(pendingView.finalOutput, null);
      assert.equal(pendingView.totalCostCredits, 0);
      assert.equal("source" in pendingView, false, "DTO must stay storage-transparent");

      await queue.drain();

      const completedView = await engine.getStatus({ userId: "user-a", runId: accepted.runId });
      assert.equal(completedView.status, "completed");
      assert.equal(completedView.isTerminal, true);
      assert.equal(completedView.currentNode, null);
      assert.deepEqual(completedView.finalOutput, { n_text: { text: "Hello Flow Engine" } });
      assert.equal(completedView.nodeSummaries.n_text.status, "completed");
      assert.equal(completedView.nodeSummaries.n_text.cost, 0);
      assert.equal(completedView.nodeSummaries.n_text.error, null);
      assert.equal(completedView.errorSummary, null);
      assert.equal(completedView.totalCostCredits, 0);
      assert.ok(completedView.startedAt);
      assert.ok(completedView.finishedAt);

      // Race-free terminal transition: Redis live key deleted once history persisted
      assert.equal(activeRuns.hasLiveStatus(accepted.runId), false);

      // Privacy invariant: $trigger input never stored in persisted history row
      const rawRow = history.getRawRow(accepted.runId);
      assert.equal(JSON.stringify(rawRow).includes("must-never-persist"), false);

      // 2. Observe mid-execution "running" transition and currentNode
      const gatedAccepted = await engine.addJob({
        userId: "user-a",
        flow: {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [{ id: "n_gate", type: "test.gate", typeVersion: 1, params: {} }],
          connections: {},
        },
      });
      const drainPromise = queue.drain();
      await nodeEntered;

      const runningView = await engine.getStatus({ userId: "user-a", runId: gatedAccepted.runId });
      assert.equal(runningView.status, "running");
      assert.equal(runningView.isTerminal, false);
      assert.equal(runningView.currentNode, "n_gate");

      releaseNode();
      await drainPromise;

      const gatedDone = await engine.getStatus({ userId: "user-a", runId: gatedAccepted.runId });
      assert.equal(gatedDone.status, "completed");
      assert.deepEqual(gatedDone.finalOutput, { n_gate: { text: "gated-ok" } });
    } finally {
      await worker.stop();
    }
    assert.equal(worker.isRunning, false);
  });

  it("isolates start-time flow and input snapshots from post-addJob caller mutation", async () => {
    const { engine, queue } = createTestFlowEngine();
    const worker = await engine.consumeJobs();

    try {
      const flow = makeTextFlow("Original immutable text", "n_text");
      const input = { nested: { label: "original" } };

      const accepted = await engine.addJob({ userId: "user-snap", flow, input });

      // Mutate caller objects immediately after addJob resolves
      flow.nodes[0].params.text = "MUTATED AFTER START";
      flow.nodes.push({ id: "n_injected", type: "core.text", typeVersion: 1, params: { text: "injected" } });
      input.nested.label = "MUTATED";

      await queue.drain();

      const view = await engine.getStatus({ userId: "user-snap", runId: accepted.runId });
      assert.equal(view.status, "completed");
      assert.deepEqual(view.finalOutput, { n_text: { text: "Original immutable text" } });
      assert.deepEqual(Object.keys(view.nodeSummaries), ["n_text"]);
    } finally {
      await worker.stop();
    }
  });

  it("throws permanent 404 FlowNotFoundError for unknown runId or foreign-tenant userId (live and historical)", async () => {
    const { engine, queue } = createTestFlowEngine();
    const worker = await engine.consumeJobs();

    try {
      await assert.rejects(
        () => engine.getStatus({ userId: "user-a", runId: "non-existent-run" }),
        (err) => err instanceof FlowNotFoundError && err.statusCode === 404 && err.kind === "permanent"
      );

      const { runId } = await engine.addJob({ userId: "user-a", flow: makeTextFlow("Private") });

      // Foreign user blocked while live in ActiveRunsStore
      await assert.rejects(
        () => engine.getStatus({ userId: "user-b", runId }),
        (err) => err instanceof FlowNotFoundError && err.statusCode === 404 && err.kind === "permanent"
      );

      await queue.drain();

      // Foreign user still blocked after transition to RunHistoryService
      await assert.rejects(
        () => engine.getStatus({ userId: "user-b", runId }),
        (err) => err instanceof FlowNotFoundError && err.statusCode === 404 && err.kind === "permanent"
      );
    } finally {
      await worker.stop();
    }
  });

  it("validates worker concurrency strictly within 3..6 and guarantees idempotent consumeJobs / stop", async () => {
    const { engine, queue } = createTestFlowEngine();

    for (const invalid of [0, 2, 7, 3.5, "4", null, NaN]) {
      await assert.rejects(
        () => engine.consumeJobs({ concurrency: invalid }),
        (err) => err instanceof FlowValidationError && err.kind === "permanent"
      );
    }

    const h1 = await engine.consumeJobs({ concurrency: 5 });
    const h2 = await engine.consumeJobs({ concurrency: 3 });
    assert.strictEqual(h1, h2, "Idempotent consumeJobs returns existing active handle");
    assert.equal(queue.getLastConcurrency(), 5);
    assert.equal(h1.isRunning, true);

    await h1.stop();
    await h1.stop();
    assert.equal(h1.isRunning, false);
    assert.equal(queue.isConsumerRunning(), false);
  });

  it("enforces core.text 64 KB cap, fail-closed System Node rejection, and boot node validation", async () => {
    // Boot validation rejects malformed extraNodes
    assert.throws(
      () => createTestFlowEngine({ extraNodes: [{ description: { name: "bad" } }] }),
      (err) => err instanceof FlowInfrastructureError && err.kind === "permanent"
    );

    const { engine, queue } = createTestFlowEngine({
      extraNodes: [
        {
          description: {
            name: "sys.secret",
            version: 1,
            visibility: "system",
            displayName: "Internal Secret Node",
          },
          paramsSchema: {
            safeParse(v) {
              return { success: true, data: v || {} };
            },
          },
          async execute() {
            return { kind: "output", outputs: [[{ json: { ok: true } }]] };
          },
        },
      ],
    });

    const worker = await engine.consumeJobs();
    try {
      // System Node rejected fail-closed by default
      const sysFlow = {
        schemaVersion: 1,
        settings: { timeoutSeconds: 60 },
        nodes: [{ id: "n_sys", type: "sys.secret", typeVersion: 1, params: {} }],
        connections: {},
      };

      await assert.rejects(
        () => engine.addJob({ userId: "user-a", flow: sysFlow }),
        (err) => err instanceof FlowForbiddenNodeError && err.statusCode === 403 && err.kind === "permanent"
      );

      // Explicitly trusted caller can invoke System Node
      const trusted = await engine.addJob({ userId: "user-a", flow: sysFlow, allowSystemNodes: true });
      await queue.drain();
      const trustedView = await engine.getStatus({ userId: "user-a", runId: trusted.runId });
      assert.equal(trustedView.status, "completed");
      assert.deepEqual(trustedView.finalOutput, { n_sys: { ok: true } });

      // core.text > 64 KB UTF-8 fails node cleanly with permanent FlowValidationError summary
      const oversized = await engine.addJob({
        userId: "user-a",
        flow: makeTextFlow("a".repeat(65_537), "n_big"),
      });
      await queue.drain();
      const bigView = await engine.getStatus({ userId: "user-a", runId: oversized.runId });
      assert.equal(bigView.status, "failed");
      assert.equal(bigView.isTerminal, true);
      assert.equal(bigView.errorSummary.kind, "permanent");
      assert.equal(bigView.errorSummary.nodeId, "n_big");
    } finally {
      await worker.stop();
    }
  });

  it("isolates concurrent multi-tenant runs, swallows failing history writes, and compensates enqueue failures", async () => {
    const { engine, queue, activeRuns, history } = createTestFlowEngine();
    const worker = await engine.consumeJobs({ concurrency: 4 });

    try {
      // 1. Concurrent multi-tenant runs (Cat vs. Car)
      const [catRun, carRun] = await Promise.all([
        engine.addJob({ userId: "tenant-cat", flow: makeTextFlow("Cat output", "n_out") }),
        engine.addJob({ userId: "tenant-car", flow: makeTextFlow("Car output", "n_out") }),
      ]);
      await queue.drain();

      const [catView, carView] = await Promise.all([
        engine.getStatus({ userId: "tenant-cat", runId: catRun.runId }),
        engine.getStatus({ userId: "tenant-car", runId: carRun.runId }),
      ]);
      assert.deepEqual(catView.finalOutput, { n_out: { text: "Cat output" } });
      assert.deepEqual(carView.finalOutput, { n_out: { text: "Car output" } });

      // 2. Failing history writes never fail a run; terminal fallback record answers getStatus
      history.setFailAllWrites(true);
      const resilient = await engine.addJob({ userId: "tenant-resilient", flow: makeTextFlow("Still works") });
      await queue.drain();

      const resilientView = await engine.getStatus({ userId: "tenant-resilient", runId: resilient.runId });
      assert.equal(resilientView.status, "completed");
      assert.equal(resilientView.isTerminal, true);
      assert.equal(activeRuns.hasLiveStatus(resilient.runId), true, "Terminal fallback kept in ActiveRunsStore when DB write fails");
      history.setFailAllWrites(false);

      // 3. Enqueue failure compensates live status and throws transient FlowInfrastructureError
      queue.setFailNextEnqueue(new Error("Redis ECONNREFUSED"));
      await assert.rejects(
        () => engine.addJob({ userId: "tenant-err", flow: makeTextFlow("Will not enqueue") }),
        (err) => err instanceof FlowInfrastructureError && isTransientFlowError(err)
      );
      assert.equal(
        Object.values(activeRuns.dump()).some((r) => r.userId === "tenant-err"),
        false,
        "Live status must be cleaned up on enqueue failure"
      );
    } finally {
      await worker.stop();
    }
  });

  it("exposes uniform typed FlowEngineError subclasses and classification predicates", () => {
    const instances = [
      new FlowEngineError("E_BASE", "base", { kind: "permanent" }),
      new FlowValidationError("invalid"),
      new FlowForbiddenNodeError("forbidden"),
      new FlowNotFoundError("missing"),
      new FlowExecutionError("transient upstream", { kind: "transient", nodeId: "n1" }),
      new FlowTimeoutError("timed out", { nodeId: "n2" }),
      new FlowInfrastructureError("redis down", { kind: "transient" }),
    ];

    for (const err of instances) {
      assert.equal(isFlowEngineError(err), true);
      assert.equal(err.retryable, err.kind === "transient");
      assert.equal(err.billingAction, "NONE");
      const summary = err.toSummary();
      assert.deepEqual(Object.keys(summary).sort(), ["code", "kind", "message", "nodeId"]);
    }

    assert.equal(isTransientFlowError(instances[1]), false);
    assert.equal(isTransientFlowError(instances[4]), true);
    assert.equal(isTransientFlowError(instances[5]), true);
    assert.equal(isTransientFlowError(instances[6]), true);
    assert.equal(isFlowEngineError(new Error("plain")), false);
    assert.equal(isTransientFlowError(new Error("plain")), false);
  });

  it("seals NodeExecutionContext, caps persisted finalOutput at 64 KB, and falls back to history on transient Redis read failure", async () => {
    let observedCtxKeys = null;
    let ctxFrozen = false;

    const { engine, queue, activeRuns } = createTestFlowEngine({
      extraNodes: [
        {
          description: {
            name: "test.inspect",
            version: 1,
            visibility: "public",
            displayName: "Inspect Context",
          },
          paramsSchema: {
            safeParse(v) {
              return { success: true, data: v || {} };
            },
          },
          async execute(ctx) {
            observedCtxKeys = Object.keys(ctx).sort();
            ctxFrozen = Object.isFrozen(ctx);
            const first = ctx.getInputItem(0);
            return { kind: "output", outputs: [[{ json: { seen: first?.json?.tag ?? null } }]] };
          },
        },
      ],
    });

    const worker = await engine.consumeJobs();
    try {
      // 1. Sealed NodeExecutionContext check
      const inspectRun = await engine.addJob({
        userId: "u-ctx",
        input: { tag: "from-trigger" },
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_ctx", type: "test.inspect", typeVersion: 1, params: {} }],
          connections: {},
        },
      });
      await queue.drain();
      assert.equal(ctxFrozen, true);
      assert.deepEqual(observedCtxKeys, [
        "getInputItem",
        "getInputItems",
        "getInputPorts",
        "logger",
        "models",
        "nodeId",
        "params",
        "runId",
        "signal",
        "timeoutMs",
        "userId",
        "workspace",
      ]);

      // 2. ActiveRunsStore transient read outage falls back transparently to RunHistoryService
      activeRuns.setFailReads(true);
      const fallbackView = await engine.getStatus({ userId: "u-ctx", runId: inspectRun.runId });
      assert.equal(fallbackView.status, "completed");
      assert.deepEqual(fallbackView.finalOutput, { n_ctx: { seen: "from-trigger" } });
      activeRuns.setFailReads(false);

      // 3. Combined terminal finalOutput > 64 KB is deterministically capped in RunHistoryService
      const twoLargeTerminals = {
        schemaVersion: 1,
        nodes: [
          { id: "n_a", type: "core.text", typeVersion: 1, params: { text: "a".repeat(40_000) } },
          { id: "n_b", type: "core.text", typeVersion: 1, params: { text: "b".repeat(40_000) } },
        ],
        connections: {},
      };
      const cappedRun = await engine.addJob({ userId: "u-ctx", flow: twoLargeTerminals });
      await queue.drain();
      const cappedView = await engine.getStatus({ userId: "u-ctx", runId: cappedRun.runId });
      assert.equal(cappedView.status, "completed");
      assert.equal(cappedView.finalOutput._truncated, true);
      assert.ok(Buffer.byteLength(JSON.stringify(cappedView.finalOutput), "utf8") <= 65_536);
    } finally {
      await worker.stop();
    }
  });

  it("validateFlow validates linear and fan-out flows with zero queue/Redis/DB ports and enforces allowSystemNodes", async () => {
    const pureEngine = createFlowEngineSystem({
      queue: null,
      activeRuns: null,
      history: null,
      models: null,
      extraNodes: [
        {
          description: {
            name: "sys.secret",
            version: 1,
            visibility: "system",
            layer: "base",
            displayName: "System Secret",
            category: "system",
            summary: "Fixture system node for allowSystemNodes validation.",
            capabilities: [],
            inputs: [],
            outputs: [{ key: "main", type: "main", displayName: "Out" }],
            properties: [],
          },
          paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
          execute: async () => ({ ok: true }),
        },
      ],
    });

    const fanOutFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "n_root", type: "core.text", typeVersion: 1, params: { text: "root" } },
        { id: "n_left", type: "core.text", typeVersion: 1, params: { text: "{{ $node[\"n_root\"].json.text }}-L" } },
        { id: "n_right", type: "core.text", typeVersion: 1, params: { text: "{{ $node[\"n_root\"].json.text }}-R" } },
      ],
      connections: {
        n_root: {
          main: [[{ node: "n_left", type: "main", index: 0 }, { node: "n_right", type: "main", index: 0 }]],
        },
      },
    };

    assert.deepEqual(await pureEngine.validateFlow({ flow: fanOutFlow }), {
      valid: true,
      nodeOrder: ["n_root", "n_left", "n_right"],
      nodeCount: 3,
      terminalNodeIds: ["n_left", "n_right"],
    });

    const cyclicFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "a", type: "core.text", typeVersion: 1, params: { text: "a" } },
        { id: "b", type: "core.text", typeVersion: 1, params: { text: "b" } },
      ],
      connections: {
        a: { main: [[{ node: "b", type: "main", index: 0 }]] },
        b: { main: [[{ node: "a", type: "main", index: 0 }]] },
      },
    };
    await assert.rejects(
      () => pureEngine.validateFlow({ flow: cyclicFlow }),
      (err) => err instanceof FlowValidationError && err.code === "CYCLE_DETECTED"
    );

    const sysFlow = {
      schemaVersion: 1,
      nodes: [{ id: "n_sys", type: "sys.secret", typeVersion: 1, params: {} }],
      connections: {},
    };
    await assert.rejects(
      () => pureEngine.validateFlow({ flow: sysFlow }),
      (err) => err instanceof FlowForbiddenNodeError && err.statusCode === 403
    );
    assert.equal((await pureEngine.validateFlow({ flow: sysFlow, allowSystemNodes: true })).valid, true);
  });

  it("runFlow executes single flows directly without Redis, DB, or userId by default, and optionally records history", async () => {
    const llmCalls = [];
    const directOnly = createFlowEngineSystem({
      queue: null,
      activeRuns: null,
      history: null,
      models: {
        runModel: async (req) => {
          llmCalls.push(req);
          return { content: `DIRECT:${req.prompt}` };
        },
      },
    });

    // 1. Pure single-run core.text flow with ZERO userId, ZERO Redis, ZERO DB
    const pureTextFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "n_text", type: "core.text", typeVersion: 1, params: { text: "Hi {{ $trigger.who }}" } },
      ],
      connections: {},
    };
    const pureView = await directOnly.runFlow({ flow: pureTextFlow, input: { who: "World" } });
    assert.equal(pureView.status, "completed");
    assert.equal(pureView.isTerminal, true);
    assert.equal(pureView.userId, null);
    assert.deepEqual(pureView.finalOutput, { n_text: { text: "Hi World" } });

    // Blank userId string still fails validation, and recordHistory: true requires userId
    await assert.rejects(
      () => directOnly.runFlow({ userId: "   ", flow: pureTextFlow }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_USER_ID"
    );
    await assert.rejects(
      () => directOnly.runFlow({ flow: pureTextFlow, recordHistory: true }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_USER_ID"
    );

    const chainFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "n_idea", type: "core.text", typeVersion: 1, params: { text: "Hello {{ $trigger.name }}" } },
        { id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "{{ $node[\"n_idea\"].json.text }}", systemPrompt: "Be brief" } },
      ],
      connections: {
        n_idea: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
      },
    };

    const view = await directOnly.runFlow({
      userId: "u-direct",
      flow: chainFlow,
      input: { name: "OpenArt" },
    });

    assert.equal(view.status, "completed");
    assert.equal(view.isTerminal, true);
    assert.equal(view.userId, "u-direct");
    assert.deepEqual(view.finalOutput, { n_llm: { text: "DIRECT:Hello OpenArt" } });
    assert.equal(view.nodeSummaries.n_idea.status, "completed");
    assert.equal(view.nodeSummaries.n_llm.status, "completed");
    assert.equal(llmCalls.length, 1);
    assert.equal(llmCalls[0].systemPrompt, "Be brief");

    // recordHistory: true with history: null fails closed cleanly
    await assert.rejects(
      () => directOnly.runFlow({ userId: "u-direct", flow: chainFlow, input: { name: "X" }, recordHistory: true }),
      (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_HISTORY_PORT_UNAVAILABLE"
    );

    // recordHistory: true persists compact finalOutput into RunHistoryService without touching Redis or BullMQ
    const { engine, history } = createTestFlowEngine({
      queue: null,
      activeRuns: null,
      models: { runModel: async ({ prompt }) => ({ content: `SAVED:${prompt}` }) },
    });
    const recorded = await engine.runFlow({
      userId: "u-direct",
      flow: chainFlow,
      input: { name: "Saved" },
      recordHistory: true,
    });
    assert.equal(recorded.status, "completed");
    const persisted = await engine.getRun({ userId: "u-direct", runId: recorded.runId });
    assert.deepEqual(persisted.finalOutput, { n_llm: { text: "SAVED:Hello Saved" } });
    assert.equal(history.getRawRow(recorded.runId).final_output.n_llm.text, "SAVED:Hello Saved");
  });

  it("composes addJob + consumeJobs(handler) + single base runFlow freely so workers manage multi-job runs without duplicate run tools", async () => {
    const { engine, queue } = createTestFlowEngine();
    assert.deepEqual(Object.keys(engine).sort(), [
      "addJob",
      "cancelRun",
      "consumeJobs",
      "deleteFlow",
      "deleteOldRuns",
      "getFlow",
      "getRun",
      "getStatus",
      "listFlows",
      "listNodeTypes",
      "listRuns",
      "runFlow",
      "saveFlow",
      "updateFlow",
      "validateFlow",
    ]);

    const flow = makeTextFlow("Composable tools work");
    const check = await engine.validateFlow({ flow });
    assert.equal(check.valid, true);

    const added = await engine.addJob({ userId: "u-compose", flow });
    assert.equal(added.status, "pending");
    assert.equal(added.queued, true);
    assert.equal(added.deduplicated, false);

    const seenRunIds = [];
    const worker = await engine.consumeJobs(
      async (job, live) => {
        seenRunIds.push(job.runId);
        await live.markRunning();
        const result = await engine.runFlow({
          runId: job.runId,
          userId: job.userId,
          flow: job.snapshot,
          input: job.input,
          allowSystemNodes: job.allowSystemNodes,
          recordHistory: true,
          onNodeStart: (nodeId) => live.markNode(nodeId),
        });
        await live.complete(result);
        return result;
      },
      { concurrency: 4, sweepIntervalMs: 0, runInitialSweep: false }
    );
    try {
      await queue.drain();
      assert.deepEqual(seenRunIds, [added.runId]);

      const status = await engine.getStatus({ userId: "u-compose", runId: added.runId });
      assert.equal(status.status, "completed");
      assert.deepEqual(status.finalOutput, { n_text: { text: "Composable tools work" } });

      const hist = await engine.getRun({ userId: "u-compose", runId: added.runId });
      assert.equal(hist.runId, added.runId);
    } finally {
      await worker.stop();
    }

    // If a custom consumeJobs handler throws before live.complete(), consumeJobs automatically marks live status failed
    const { engine: errEngine, queue: errQueue, activeRuns: errActive } = createTestFlowEngine();
    const badAdded = await errEngine.addJob({ userId: "u-throw", flow });
    const errWorker = await errEngine.consumeJobs(
      async (job, live) => {
        await live.markRunning();
        throw new FlowValidationError("Corrupted job payload", { code: "FLOW_SCHEMA_INVALID" });
      },
      { concurrency: 4, sweepIntervalMs: 0, runInitialSweep: false }
    );
    try {
      await assert.rejects(
        () => errQueue.drain(),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_SCHEMA_INVALID"
      );
      const liveAfter = errActive.getLiveRaw(badAdded.runId);
      assert.equal(liveAfter.status, "failed");
      assert.equal(liveAfter.errorSummary.code, "FLOW_SCHEMA_INVALID");
    } finally {
      await errWorker.stop();
    }
  });
});
