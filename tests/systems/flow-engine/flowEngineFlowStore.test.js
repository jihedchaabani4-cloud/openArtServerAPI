/**
 * System 7 (`flow-engine`) — Persistent `public.flows` Storage & `FlowStoreService` Tests (#73 / Rule R20).
 *
 * Strictly public-seam: imports ONLY `#flow-engine/tools`, `node:*`, and `tests/helpers/*`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FlowInfrastructureError,
  FlowNotFoundError,
  FlowValidationError,
} from "#flow-engine/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

function makeTextFlow(text = "hello", nodeId = "n_text") {
  return {
    schemaVersion: 1,
    nodes: [{ id: nodeId, type: "core.text", typeVersion: 1, params: { text } }],
    connections: {},
  };
}

function makePlatformSaveFlow() {
  return {
    schemaVersion: 1,
    nodes: [
      {
        id: "save_node",
        type: "workspace.save_media",
        typeVersion: 1,
        params: {
          projectId: "{{ $trigger.projectId }}",
          url: "{{ $trigger.url }}",
          displayName: "{{ $trigger.displayName }}",
        },
      },
    ],
    connections: {},
  };
}

describe("System 7: Flow Engine — FlowStoreService CRUD, Tenant Isolation & Automatic flowLoader (#73)", () => {
  it("supports full user flow CRUD (saveFlow, getFlow, updateFlow, listFlows with keyset pagination, deleteFlow)", async () => {
    const { engine, clock } = createTestFlowEngine();

    const f1 = await engine.saveFlow({
      userId: "u-alice",
      name: "First Flow",
      description: "Initial description",
      flow: makeTextFlow("v1"),
    });
    assert.ok(f1.flowId);
    assert.equal(f1.userId, "u-alice");
    assert.equal(f1.trust, "user");
    assert.equal(f1.name, "First Flow");
    assert.equal(f1.description, "Initial description");
    assert.equal(f1.flow.nodes[0].params.text, "v1");

    clock.advanceBy(1000);
    const f2 = await engine.saveFlow({
      userId: "u-alice",
      name: "Second Flow",
      flow: makeTextFlow("v2"),
    });

    clock.advanceBy(1000);
    const f3 = await engine.saveFlow({
      userId: "u-alice",
      name: "Third Flow",
      flow: makeTextFlow("v3"),
    });

    // getFlow returns saved flow for owner
    const fetched = await engine.getFlow({ userId: "u-alice", flowId: f1.flowId });
    assert.equal(fetched.flowId, f1.flowId);
    assert.equal(fetched.flow.nodes[0].params.text, "v1");

    // updateFlow overwrites in place (ADR-0022 §3)
    clock.advanceBy(1000);
    const updated = await engine.updateFlow({
      userId: "u-alice",
      flowId: f1.flowId,
      name: "First Flow Renamed",
      flow: makeTextFlow("v1-updated"),
    });
    assert.equal(updated.name, "First Flow Renamed");
    assert.equal(updated.flow.nodes[0].params.text, "v1-updated");

    // listFlows returns newest updated_at first with keyset cursor pagination
    const page1 = await engine.listFlows({ userId: "u-alice", limit: 2 });
    assert.equal(page1.items.length, 2);
    assert.equal(page1.items[0].flowId, f1.flowId);
    assert.equal(page1.items[1].flowId, f3.flowId);
    assert.equal("flow" in page1.items[0], false, "listFlows summaries must omit full definition");
    assert.ok(page1.nextCursor);

    const page2 = await engine.listFlows({ userId: "u-alice", limit: 2, cursor: page1.nextCursor });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0].flowId, f2.flowId);
    assert.equal(page2.nextCursor, null);

    // deleteFlow deletes owner's flow and subsequent getFlow throws FLOW_NOT_FOUND
    const del = await engine.deleteFlow({ userId: "u-alice", flowId: f2.flowId });
    assert.deepEqual(del, { deleted: true, flowId: f2.flowId });
    await assert.rejects(
      () => engine.getFlow({ userId: "u-alice", flowId: f2.flowId }),
      (err) => err instanceof FlowNotFoundError && err.code === "FLOW_NOT_FOUND"
    );
  });

  it("enforces strict tenant isolation and allows workspace nodes in both user and platform flows", async () => {
    const { engine } = createTestFlowEngine();

    // User flow can include workspace.save_media directly (no system-node gate)
    const userSaveFlow = await engine.saveFlow({
      userId: "u-alice",
      name: "User Media Saver",
      flow: makePlatformSaveFlow(),
    });
    assert.equal(userSaveFlow.trust, "user");
    assert.equal(userSaveFlow.userId, "u-alice");

    // Platform flow MUST still have userId: null
    await assert.rejects(
      () =>
        engine.saveFlow({
          userId: "u-alice",
          trust: "platform",
          name: "Bad Platform Owner",
          flow: makePlatformSaveFlow(),
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_USER_ID"
    );

    const plat = await engine.saveFlow({
      trust: "platform",
      name: "Platform Media Saver",
      flow: makePlatformSaveFlow(),
    });
    assert.equal(plat.trust, "platform");
    assert.equal(plat.userId, null);

    // User flow saved by Alice cannot be read, updated, deleted, or executed by Bob
    const aliceFlow = await engine.saveFlow({
      userId: "u-alice",
      name: "Alice Private",
      flow: makeTextFlow("secret"),
    });

    await assert.rejects(
      () => engine.getFlow({ userId: "u-bob", flowId: aliceFlow.flowId }),
      (err) => err instanceof FlowNotFoundError
    );
    await assert.rejects(
      () => engine.updateFlow({ userId: "u-bob", flowId: aliceFlow.flowId, name: "Hacked" }),
      (err) => err instanceof FlowNotFoundError
    );
    await assert.rejects(
      () => engine.deleteFlow({ userId: "u-bob", flowId: aliceFlow.flowId }),
      (err) => err instanceof FlowNotFoundError
    );
    await assert.rejects(
      () => engine.runFlow({ userId: "u-bob", flowId: aliceFlow.flowId }),
      (err) => err instanceof FlowNotFoundError && err.code === "FLOW_NOT_FOUND"
    );

    // Platform flow is readable by any user (unless includePlatform: false) and cannot be deleted as user
    const bobReadsPlat = await engine.getFlow({ userId: "u-bob", flowId: plat.flowId });
    assert.equal(bobReadsPlat.flowId, plat.flowId);
    await assert.rejects(
      () => engine.getFlow({ userId: "u-bob", flowId: plat.flowId, includePlatform: false }),
      (err) => err instanceof FlowNotFoundError
    );
    await assert.rejects(
      () => engine.deleteFlow({ userId: "u-bob", flowId: plat.flowId }),
      (err) => err instanceof FlowNotFoundError
    );
  });

  it("auto-wires FlowStoreService as default flowLoader: supports flowId-only runFlow/addJob, nested saved platform sub-flows, DB-free worker execution, and snapshot pinning", async () => {
    const { engine, queue, flowStore, workspace } = createTestFlowEngine();

    // 1. Save a platform-trusted sub-flow that uses workspace.save_media@1 (System Node)
    const platSaver = await engine.saveFlow({
      trust: "platform",
      name: "Platform Save Media Subflow",
      flow: makePlatformSaveFlow(),
    });

    // 2. Save a user main flow that calls the saved platform sub-flow by its flowId
    const userMain = await engine.saveFlow({
      userId: "u-alice",
      name: "User Main Composed Flow",
      flow: {
        schemaVersion: 1,
        nodes: [
          {
            id: "prep",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [
                { name: "displayName", value: "{{ $trigger.rawTitle.trim().toUpperCase() }}" },
                { name: "url", value: "{{ $trigger.imageUrl }}" },
                { name: "projectId", value: "{{ $trigger.projectId }}" },
              ],
            },
          },
          {
            id: "save_via_plat",
            type: "core.execute_flow",
            typeVersion: 1,
            params: {
              source: "database",
              workflowId: platSaver.flowId,
              mode: "once",
            },
          },
        ],
        connections: {
          prep: { main: [[{ node: "save_via_plat", type: "main", index: 0 }]] },
        },
      },
    });

    // 3. Validate and run directly via flowId (without passing `flow`)!
    const valid = await engine.validateFlow({ userId: "u-alice", flowId: userMain.flowId });
    assert.equal(valid.valid, true);
    assert.deepEqual(valid.nodeOrder, ["prep", "save_via_plat"]);

    flowStore.resetReadCount();

    // 4. Enqueue via addJob({ userId, flowId }) -> preloads root + platform subflow ONCE before queue!
    const queued = await engine.addJob({
      userId: "u-alice",
      flowId: userMain.flowId,
      input: {
        rawTitle: "  sunset hero  ",
        imageUrl: "https://cdn.example.com/sunset.png",
        projectId: "proj-1",
      },
    });
    const readsDuringAddJob = flowStore.getReadCount();
    assert.equal(readsDuringAddJob, 2, "addJob must load root + sub-flow once each before enqueue");

    // 5. Mutate saved userMain flow in DB AFTER addJob -> queued run MUST use frozen snapshot!
    await engine.updateFlow({
      userId: "u-alice",
      flowId: userMain.flowId,
      flow: makeTextFlow("OVERWRITTEN_AFTER_ENQUEUE"),
    });

    flowStore.resetReadCount();
    const worker = await engine.consumeJobs();
    try {
      await queue.drain();
    } finally {
      await worker.stop();
    }

    assert.equal(
      flowStore.getReadCount(),
      0,
      "Worker execution MUST perform zero DB reads on public.flows"
    );

    const run = await engine.getRun({ userId: "u-alice", runId: queued.runId });
    assert.equal(run.status, "completed");
    assert.equal(run.flowId, userMain.flowId);
    assert.equal(workspace.calls.length, 1);
    assert.equal(workspace.calls[0].displayName, "SUNSET HERO");
    assert.ok(run.finalOutput.save_via_plat.mediaId);
  });

  it("rejects self-referencing updates, missing flowStore port, and invalid inputs cleanly", async () => {
    const { engine } = createTestFlowEngine();
    const saved = await engine.saveFlow({
      userId: "u-1",
      name: "Cycle Guard",
      flow: makeTextFlow("ok"),
    });

    // Updating a flow so it calls itself -> FLOW_SUBFLOW_CYCLE
    await assert.rejects(
      () =>
        engine.updateFlow({
          userId: "u-1",
          flowId: saved.flowId,
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "self_call",
                type: "core.execute_flow",
                typeVersion: 1,
                params: { source: "database", workflowId: saved.flowId, mode: "once" },
              },
            ],
            connections: {},
          },
        }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_SUBFLOW_CYCLE"
    );

    // Explicit flowStore: null fails closed with FLOW_STORE_PORT_UNAVAILABLE
    const { engine: noStore } = createTestFlowEngine({ flowStore: null });
    await assert.rejects(
      () => noStore.saveFlow({ userId: "u-1", name: "No Store", flow: makeTextFlow("x") }),
      (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_STORE_PORT_UNAVAILABLE"
    );
  });
});
