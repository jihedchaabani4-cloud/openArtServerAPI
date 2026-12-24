import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  getRun,
  listRuns,
  deleteOldRuns,
  FlowValidationError,
  FlowNotFoundError,
  FlowInfrastructureError,
  isTransientFlowError,
} from "#flow-engine/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

function makeTextFlow(text = "Hello", nodeId = "n_text") {
  return {
    schemaVersion: 1,
    settings: { timeoutSeconds: 60 },
    nodes: [{ id: nodeId, type: "core.text", typeVersion: 1, params: { text } }],
    connections: {},
  };
}

describe("System 7: Flow Engine — RunHistoryService CRUD, 64 KB Cap, Idempotency & Fallback (#53)", () => {
  describe("Slice 1 — Public history tools (getRun, listRuns, deleteOldRuns) & lazy default repository", () => {
    it("cold-boots in NODE_ENV=production with empty SUPABASE_URL/SUPABASE_KEY/REDIS_URL without eager DB I/O", () => {
      const script = `
        import * as tools from "#flow-engine/tools";
        const handle = tools.createFlowEngineSystem();
        console.log("RESULT:" + JSON.stringify({
          frozen: Object.isFrozen(handle),
          hasHistoryTools:
            typeof handle.getRun === "function" &&
            typeof handle.listRuns === "function" &&
            typeof handle.deleteOldRuns === "function",
        }));
      `;

      const res = spawnSync(process.execPath, ["--input-type=module"], {
        input: script,
        env: {
          ...process.env,
          NODE_ENV: "production",
          SUPABASE_URL: "",
          SUPABASE_KEY: "",
          SUPABASE_SERVICE_ROLE_KEY: "",
          REDIS_URL: "",
        },
        encoding: "utf8",
        timeout: 8000,
      });

      assert.equal(res.status, 0, `Cold boot failed (status=${res.status}): ${res.stderr}`);
      const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"));
      assert.ok(line, `Missing RESULT line: ${res.stdout}`);
      assert.deepEqual(JSON.parse(line.slice("RESULT:".length)), {
        frozen: true,
        hasHistoryTools: true,
      });
    });

    it("fails closed on unbound top-level getRun, listRuns, and deleteOldRuns and binds cleanly with bindDefault: true", async () => {
      for (const call of [
        () => getRun({ userId: "u-1", runId: randomUUID() }),
        () => listRuns({ userId: "u-1" }),
        () => deleteOldRuns({ olderThan: "2026-12-24T00:00:00.000Z" }),
      ]) {
        await assert.rejects(
          call,
          (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_ENGINE_NOT_CONFIGURED"
        );
      }

      const script = `
        import * as tools from "#flow-engine/tools";
        import {
          createFakeClock,
          createInMemoryFlowQueue,
          createInMemoryActiveRunsStore,
          createInMemoryFlowRunRepository,
        } from "./tests/helpers/flowEngineFakes.js";

        const clock = createFakeClock(Date.parse("2026-12-24T10:00:00.000Z"));
        const queue = createInMemoryFlowQueue();
        const activeRuns = createInMemoryActiveRunsStore({ clock });
        const history = createInMemoryFlowRunRepository({ clock });
        tools.createFlowEngineSystem({ clock, queue, activeRuns, history, bindDefault: true });

        await tools.startFlowWorker({ concurrency: 3 });
        const accepted = await tools.startRun({
          userId: "u-bound",
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "persisted" } }],
            connections: {},
          },
        });
        await queue.drain();

        const run = await tools.getRun({ userId: "u-bound", runId: accepted.runId });
        const page = await tools.listRuns({ userId: "u-bound", limit: 10 });
        clock.advanceBy(60_000);
        const deleted = await tools.deleteOldRuns({ olderThan: new Date(clock.now()).toISOString() });
        await tools.stopFlowWorker();

        console.log("RESULT:" + JSON.stringify({
          gotStatus: run.status,
          listedCount: page.items.length,
          deletedCount: deleted.deletedCount,
        }));
      `;

      const res = spawnSync(process.execPath, ["--import", "./tests/setup-env.js", "--input-type=module"], {
        input: script,
        encoding: "utf8",
        timeout: 8000,
      });
      assert.equal(res.status, 0, `bindDefault history tools subprocess failed: ${res.stderr}`);
      const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"));
      assert.ok(line, `Missing RESULT line: ${res.stdout}`);
      assert.deepEqual(JSON.parse(line.slice("RESULT:".length)), {
        gotStatus: "completed",
        listedCount: 1,
        deletedCount: 1,
      });
    });

    it("supports getRun and keyset-paginated listRuns (created_at DESC, id DESC) omitting heavy fields and isolating tenants", async () => {
      const { engine, clock, queue } = createTestFlowEngine();
      await engine.startFlowWorker();

      try {
        // Create 5 runs for user-a (including 2 sharing the exact same created_at timestamp to test id DESC tie-breaker)
        const createdIds = [];
        const r1 = await engine.startRun({ userId: "user-a", flow: makeTextFlow("run-1") });
        createdIds.push(r1.runId);
        clock.advanceBy(1000);
        const r2 = await engine.startRun({ userId: "user-a", flow: makeTextFlow("run-2") });
        const r3 = await engine.startRun({ userId: "user-a", flow: makeTextFlow("run-3") });
        createdIds.push(r2.runId, r3.runId);
        clock.advanceBy(1000);
        const r4 = await engine.startRun({ userId: "user-a", flow: makeTextFlow("run-4") });
        createdIds.push(r4.runId);
        clock.advanceBy(1000);
        const r5 = await engine.startRun({ userId: "user-a", flow: makeTextFlow("run-5") });
        createdIds.push(r5.runId);

        // Interleave a run belonging to user-b
        const other = await engine.startRun({ userId: "user-b", flow: makeTextFlow("private-b") });
        await queue.drain();

        // Direct getRun returns full FlowRunView and enforces tenant isolation
        const detail = await engine.getRun({ userId: "user-a", runId: r5.runId });
        assert.equal(detail.runId, r5.runId);
        assert.equal(detail.status, "completed");
        assert.equal(detail.isTerminal, true);
        assert.deepEqual(detail.finalOutput, { n_text: { text: "run-5" } });
        assert.equal(detail.nodeSummaries.n_text.status, "completed");
        assert.equal("source" in detail, false);

        await assert.rejects(
          () => engine.getRun({ userId: "user-a", runId: other.runId }),
          (err) => err instanceof FlowNotFoundError && err.statusCode === 404 && err.kind === "permanent"
        );

        // Walk all pages with limit: 2
        const page1 = await engine.listRuns({ userId: "user-a", limit: 2 });
        assert.equal(page1.items.length, 2);
        assert.equal(page1.hasMore, true);
        assert.ok(page1.nextCursor);

        const page2 = await engine.listRuns({ userId: "user-a", limit: 2, cursor: page1.nextCursor });
        assert.equal(page2.items.length, 2);
        assert.equal(page2.hasMore, true);
        assert.ok(page2.nextCursor);

        const page3 = await engine.listRuns({ userId: "user-a", limit: 2, cursor: page2.nextCursor });
        assert.equal(page3.items.length, 1);
        assert.equal(page3.hasMore, false);
        assert.equal(page3.nextCursor, null);

        const walked = [...page1.items, ...page2.items, ...page3.items];
        assert.equal(walked.length, 5);
        assert.deepEqual(new Set(walked.map((i) => i.runId)), new Set(createdIds));
        assert.equal(walked.some((i) => i.runId === other.runId), false, "Tenant isolation in listRuns");

        // Verify exact created_at DESC, id DESC order
        const tiePair = [r2.runId, r3.runId].sort((a, b) => (b.toLowerCase() > a.toLowerCase() ? 1 : -1));
        assert.deepEqual(
          walked.map((i) => i.runId),
          [r5.runId, r4.runId, tiePair[0], tiePair[1], r1.runId]
        );

        // FlowRunSummary MUST omit heavy finalOutput and nodeSummaries
        for (const summary of walked) {
          assert.equal("finalOutput" in summary, false, "FlowRunSummary must omit finalOutput");
          assert.equal("nodeSummaries" in summary, false, "FlowRunSummary must omit nodeSummaries");
          assert.equal(summary.userId, "user-a");
          assert.equal(summary.isTerminal, true);
        }

        // Invalid cursor & invalid limit rejected with permanent FlowValidationError
        for (const badCursor of ["not-valid-cursor!!!", "e30", "   ", 42]) {
          await assert.rejects(
            () => engine.listRuns({ userId: "user-a", cursor: badCursor }),
            (err) => err instanceof FlowValidationError && err.kind === "permanent" && !isTransientFlowError(err)
          );
        }
        for (const badLimit of [0, -1, 101, 2.5, "abc"]) {
          await assert.rejects(
            () => engine.listRuns({ userId: "user-a", limit: badLimit }),
            (err) => err instanceof FlowValidationError && err.kind === "permanent"
          );
        }
      } finally {
        await engine.stopFlowWorker();
      }
    });

    it("deleteOldRuns deletes ONLY terminal rows (completed/failed) older than olderThan and preserves pending/running/waiting rows", async () => {
      const { engine, clock, queue, history } = createTestFlowEngine();
      await engine.startFlowWorker();

      try {
        // Old completed run (t = 0)
        const oldCompleted = await engine.startRun({ userId: "u-ret", flow: makeTextFlow("old-ok") });
        await queue.drain();

        // Old failed run (t = +1s)
        clock.advanceBy(1000);
        const oldFailed = await engine.startRun({ userId: "u-ret", flow: makeTextFlow("x".repeat(65_537)) });
        await queue.drain();

        // Old pending run (t = +2s — never drained)
        clock.advanceBy(1000);
        const oldPending = await engine.startRun({ userId: "u-ret", flow: makeTextFlow("still-pending") });

        // Old running & waiting rows seeded directly at old timestamp
        const oldRunningId = randomUUID();
        const oldWaitingId = randomUUID();
        history.seedRow({
          id: oldRunningId,
          user_id: "u-ret",
          status: "running",
          started_at: new Date(clock.now()).toISOString(),
          created_at: new Date(clock.now()).toISOString(),
        });
        history.seedRow({
          id: oldWaitingId,
          user_id: "u-ret",
          status: "waiting",
          started_at: new Date(clock.now()).toISOString(),
          created_at: new Date(clock.now()).toISOString(),
        });

        // Advance past cutoff and create a fresh completed run
        clock.advanceBy(60_000);
        const cutoffIso = new Date(clock.now()).toISOString();
        clock.advanceBy(5_000);
        const freshCompleted = await engine.startRun({ userId: "u-ret", flow: makeTextFlow("fresh-ok") });
        // Drain only freshCompleted (leaving oldPending queued) by seeding freshCompleted via real run?
        // Actually drain oldPending? No: put freshCompleted via a dedicated second engine sharing history so oldPending stays pending!
        const freshHarness = createTestFlowEngine({ clock, history });
        await freshHarness.engine.startFlowWorker();
        const realFreshCompleted = await freshHarness.engine.startRun({
          userId: "u-ret",
          flow: makeTextFlow("real-fresh-completed"),
        });
        await freshHarness.queue.drain();
        await freshHarness.engine.stopFlowWorker();
        assert.ok(freshCompleted.runId);

        const res = await engine.deleteOldRuns({ olderThan: cutoffIso });
        assert.equal(res.deletedCount, 2, "Must delete only oldCompleted and oldFailed");

        // Old terminal rows are gone
        await assert.rejects(() => engine.getRun({ userId: "u-ret", runId: oldCompleted.runId }), FlowNotFoundError);
        await assert.rejects(() => engine.getRun({ userId: "u-ret", runId: oldFailed.runId }), FlowNotFoundError);

        // Active rows (pending, running, waiting) and newer completed/pending rows are completely untouched
        assert.equal((await engine.getRun({ userId: "u-ret", runId: oldPending.runId })).status, "pending");
        assert.equal((await engine.getRun({ userId: "u-ret", runId: oldRunningId })).status, "running");
        assert.equal((await engine.getRun({ userId: "u-ret", runId: oldWaitingId })).status, "waiting");
        assert.equal((await engine.getRun({ userId: "u-ret", runId: realFreshCompleted.runId })).status, "completed");
        assert.equal((await engine.getRun({ userId: "u-ret", runId: freshCompleted.runId })).status, "pending");

        // Rejects invalid olderThan values with permanent FlowValidationError
        for (const badDate of [null, undefined, "", "not-a-date", 12345]) {
          await assert.rejects(
            () => engine.deleteOldRuns({ olderThan: badDate }),
            (err) => err instanceof FlowValidationError && err.kind === "permanent"
          );
        }
      } finally {
        await engine.stopFlowWorker();
      }
    });
  });

  describe("Slice 2 — 64 KB final_output cap, zero-prompt/input/intermediate audit, and write-failure resilience", () => {
    it("caps multi-leaf fan-out core.text final_output > 65,536 UTF-8 bytes and stores zero $trigger or intermediate payloads", async () => {
      const { engine, queue, history } = createTestFlowEngine();
      await engine.startFlowWorker();

      try {
        // Fan-out: n_root (intermediate) -> n_leaf_a (~40 KB) and n_leaf_b (~40 KB multi-byte UTF-8)
        const fanOutFlow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            {
              id: "n_root",
              type: "core.text",
              typeVersion: 1,
              params: { text: "INTERMEDIATE_SECRET_PAYLOAD_{{ $trigger.secretInput }}" },
            },
            {
              id: "n_leaf_a",
              type: "core.text",
              typeVersion: 1,
              params: { text: "a".repeat(40_000) },
            },
            {
              id: "n_leaf_b",
              type: "core.text",
              typeVersion: 1,
              params: { text: "é".repeat(20_000) }, // 40,000 UTF-8 bytes, < 64 KB individually
            },
          ],
          connections: {
            n_root: {
              main: [[{ node: "n_leaf_a", type: "main", index: 0 }, { node: "n_leaf_b", type: "main", index: 0 }]],
            },
          },
        };

        const accepted = await engine.startRun({
          userId: "u-cap",
          flow: fanOutFlow,
          input: { secretInput: "TOP_SECRET_TRIGGER_VALUE" },
        });
        await queue.drain();

        const view = await engine.getRun({ userId: "u-cap", runId: accepted.runId });
        assert.equal(view.status, "completed");
        assert.equal(view.finalOutput._truncated, true);
        assert.equal(view.finalOutput.maxBytes, 65_536);
        assert.ok(view.finalOutput.originalBytes > 65_536);
        assert.ok(Buffer.byteLength(JSON.stringify(view.finalOutput), "utf8") <= 65_536);

        // Raw persisted row audit: zero $trigger inputs and zero intermediate non-terminal payloads
        const rawRow = history.getRawRow(accepted.runId);
        const serializedRow = JSON.stringify(rawRow);
        assert.equal(serializedRow.includes("TOP_SECRET_TRIGGER_VALUE"), false, "Must never persist $trigger input");
        assert.equal(
          serializedRow.includes("INTERMEDIATE_SECRET_PAYLOAD"),
          false,
          "Must never persist non-terminal intermediate node payloads"
        );
        assert.deepEqual(Object.keys(rawRow.node_summaries).sort(), ["n_leaf_a", "n_leaf_b", "n_root"]);
        for (const summary of Object.values(rawRow.node_summaries)) {
          assert.deepEqual(Object.keys(summary).sort(), ["cost", "error", "finishedAt", "startedAt", "status"]);
        }
      } finally {
        await engine.stopFlowWorker();
      }
    });

    it("strips all disallowed prompt/input keys from persisted final_output and never persists intermediate payloads", async () => {
      const { engine, queue, history } = createTestFlowEngine({
        extraNodes: [
          {
            description: {
              name: "test.leaky",
              version: 1,
              visibility: "public",
              displayName: "Leaky Payload Node",
            },
            paramsSchema: {
              safeParse(v) {
                return { success: true, data: v || {} };
              },
            },
            async execute() {
              return {
                kind: "output",
                outputs: [
                  [
                    {
                      json: {
                        text: "safe-terminal-text",
                        $trigger: { leaked: true },
                        prompt: "SECRET_PROMPT_TEXT",
                        systemPrompt: "SECRET_SYSTEM_PROMPT",
                        systemInstruction: "SECRET_SYSTEM_INSTRUCTION",
                        input: "SECRET_INPUT",
                        inputs: { a: "SECRET_INPUTS" },
                        params: { p: "SECRET_PARAMS" },
                        rawPayload: { raw: "SECRET_RAW" },
                        nested: {
                          ok: true,
                          prompt: "NESTED_SECRET_PROMPT",
                          rawPayload: "NESTED_RAW",
                        },
                      },
                    },
                  ],
                ],
              };
            },
          },
        ],
      });

      await engine.startFlowWorker();
      try {
        const flow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            { id: "n_mid", type: "core.text", typeVersion: 1, params: { text: "MID_ONLY_{{ $trigger.k }}" } },
            { id: "n_end", type: "test.leaky", typeVersion: 1, params: {} },
          ],
          connections: {
            n_mid: { main: [[{ node: "n_end", type: "main", index: 0 }]] },
          },
        };

        const accepted = await engine.startRun({
          userId: "u-strip",
          flow,
          input: { k: "TRIGGER_SECRET_K" },
        });
        await queue.drain();

        const rawRow = history.getRawRow(accepted.runId);
        const serializedRow = JSON.stringify(rawRow);
        for (const forbidden of [
          "TRIGGER_SECRET_K",
          "MID_ONLY_",
          "SECRET_PROMPT_TEXT",
          "SECRET_SYSTEM_PROMPT",
          "SECRET_SYSTEM_INSTRUCTION",
          "SECRET_INPUT",
          "SECRET_INPUTS",
          "SECRET_PARAMS",
          "SECRET_RAW",
          "NESTED_SECRET_PROMPT",
          "NESTED_RAW",
        ]) {
          assert.equal(serializedRow.includes(forbidden), false, `Persisted row must not contain "${forbidden}"`);
        }

        assert.deepEqual(rawRow.final_output, {
          n_end: {
            text: "safe-terminal-text",
            nested: { ok: true },
          },
        });
      } finally {
        await engine.stopFlowWorker();
      }
    });

    it("swallows finalizeRun DB failures, keeps short-TTL zero-output Redis fallback, and degrades getStatus cleanly even when DB row stays stale-running", async () => {
      const { engine, queue, activeRuns, history } = createTestFlowEngine();
      await engine.startFlowWorker();

      try {
        // Inject failure ONLY on finalizeRun so insertRun, markRunning, and updateNodeSummary succeed!
        history.setFailOnOperation("finalizeRun", new Error("Simulated Postgres connection reset on finalizeRun"));

        const accepted = await engine.startRun({
          userId: "u-res",
          flow: makeTextFlow("SENSITIVE_OUTPUT_SHOULD_NOT_BE_IN_REDIS"),
          input: { triggerTag: "TRIGGER_PAYLOAD_SHOULD_NOT_BE_IN_REDIS" },
        });
        await queue.drain();

        // DB row is stuck in stale "running" because finalizeRun threw, while Redis has short-TTL terminal fallback
        assert.equal(history.getRawRow(accepted.runId).status, "running");
        assert.equal(activeRuns.hasLiveStatus(accepted.runId), true);
        assert.ok(activeRuns.getLiveTtlMs(accepted.runId) <= 300_000, "Terminal fallback TTL must be short (<= 300s)");

        // Redis terminal record must contain ZERO prompts, inputs, or outputs
        const rawRedis = activeRuns.getLiveRaw(accepted.runId);
        const serializedRedis = JSON.stringify(rawRedis);
        assert.equal(serializedRedis.includes("SENSITIVE_OUTPUT_SHOULD_NOT_BE_IN_REDIS"), false);
        assert.equal(serializedRedis.includes("TRIGGER_PAYLOAD_SHOULD_NOT_BE_IN_REDIS"), false);
        assert.equal("finalOutput" in rawRedis, false);

        // getStatus checks RunHistoryService first, sees DB row is stale non-terminal, and degrades to Redis terminal status!
        const view = await engine.getStatus({ userId: "u-res", runId: accepted.runId });
        assert.equal(view.status, "completed");
        assert.equal(view.isTerminal, true);
        assert.equal(view.nodeSummaries.n_text.status, "completed");

        // Also verify degradation when DB read itself fails while terminal Redis record is present
        history.setFailReads(true);
        const degradedView = await engine.getStatus({ userId: "u-res", runId: accepted.runId });
        assert.equal(degradedView.status, "completed");
        assert.equal(degradedView.isTerminal, true);
        history.setFailReads(false);
      } finally {
        await engine.stopFlowWorker();
      }
    });
  });

  describe("Slice 3 — Dual-layer (userId, idempotencyKey) deduplication, validation & enqueue compensation", () => {
    it("rejects malformed idempotencyKey synchronously with permanent FlowValidationError and zero side effects", async () => {
      const { engine, queue, activeRuns, history } = createTestFlowEngine();

      for (const badKey of ["", "   ", "\t\n", "k".repeat(256), 123, { key: "x" }, true]) {
        await assert.rejects(
          () => engine.startRun({ userId: "u-bad-key", flow: makeTextFlow(), idempotencyKey: badKey }),
          (err) => err instanceof FlowValidationError && err.kind === "permanent" && !isTransientFlowError(err)
        );
      }

      assert.equal(queue.getEnqueuedJobs().length, 0);
      assert.deepEqual(activeRuns.dump(), {});
      assert.deepEqual(history.getAllRows(), []);

      // Boundary: exact 255-char key is accepted
      const accepted = await engine.startRun({
        userId: "u-ok-key",
        flow: makeTextFlow("boundary-ok"),
        idempotencyKey: "k".repeat(255),
      });
      assert.equal(accepted.status, "pending");
      assert.equal(accepted.deduplicated, false);
    });

    it("deduplicates concurrent calls, post-completion replays, and post-TTL replays while keeping tenants isolated", async () => {
      const { engine, clock, queue, activeRuns } = createTestFlowEngine();
      await engine.startFlowWorker();

      try {
        // 1. Concurrent calls with identical (userId, idempotencyKey)
        const [a, b] = await Promise.all([
          engine.startRun({ userId: "u-idem", flow: makeTextFlow("once"), idempotencyKey: "req-conc-1" }),
          engine.startRun({ userId: "u-idem", flow: makeTextFlow("once"), idempotencyKey: "req-conc-1" }),
        ]);

        assert.equal(a.runId, b.runId);
        assert.deepEqual([a.deduplicated, b.deduplicated].sort(), [false, true]);
        assert.equal(queue.getEnqueuedJobs().length, 1, "Must enqueue exactly one job for concurrent duplicates");

        // Drain to completion
        await queue.drain();

        // 2. Post-completion replay while Redis idempotency key is still alive
        const afterDone = await engine.startRun({
          userId: "u-idem",
          flow: makeTextFlow("once"),
          idempotencyKey: "req-conc-1",
        });
        assert.deepEqual(afterDone, { runId: a.runId, status: "completed", deduplicated: true });
        assert.equal(queue.getEnqueuedJobs().length, 1);

        // 3. Advance clock past 24h Redis idempotency TTL -> durable history catches the replay
        clock.advanceBy(25 * 60 * 60 * 1000);
        assert.equal(activeRuns.hasIdempotencyKey("u-idem", "req-conc-1"), false);

        const afterTtl = await engine.startRun({
          userId: "u-idem",
          flow: makeTextFlow("once"),
          idempotencyKey: "req-conc-1",
        });
        assert.deepEqual(afterTtl, { runId: a.runId, status: "completed", deduplicated: true });
        assert.equal(queue.getEnqueuedJobs().length, 1);

        // 4. Different user with the exact same idempotencyKey gets an independent fresh run
        const otherTenant = await engine.startRun({
          userId: "u-other",
          flow: makeTextFlow("other-user"),
          idempotencyKey: "req-conc-1",
        });
        assert.notEqual(otherTenant.runId, a.runId);
        assert.equal(otherTenant.status, "pending");
        assert.equal(otherTenant.deduplicated, false);
        assert.equal(queue.getEnqueuedJobs().length, 2);
      } finally {
        await engine.stopFlowWorker();
      }
    });

    it("recovers cleanly from a Postgres 23505 unique conflict race without enqueuing a duplicate job", async () => {
      const { engine, queue, activeRuns, history } = createTestFlowEngine();
      await engine.startFlowWorker();

      try {
        const first = await engine.startRun({
          userId: "u-race",
          flow: makeTextFlow("winner"),
          idempotencyKey: "req-23505",
        });
        await queue.drain();

        // Simulate Redis eviction + transient read miss on pre-check so insertRun hits Postgres 23505 directly
        activeRuns.clearIdempotencyKey("u-race", "req-23505");
        let lookupCalls = 0;
        history.setFailOnOperation("findByIdempotencyKey", () => {
          lookupCalls += 1;
          if (lookupCalls === 1) {
            return new Error("Simulated transient pre-check timeout");
          }
          return null;
        });

        const racer = await engine.startRun({
          userId: "u-race",
          flow: makeTextFlow("loser"),
          idempotencyKey: "req-23505",
        });
        assert.deepEqual(racer, { runId: first.runId, status: "completed", deduplicated: true });
        assert.equal(queue.getEnqueuedJobs().length, 1, "Must never enqueue a duplicate job on 23505 race");
        assert.deepEqual(activeRuns.dump(), {}, "Speculative live status must be cleaned up after 23505 recovery");
      } finally {
        await engine.stopFlowWorker();
      }
    });

    it("compensates enqueue failure by releasing Redis & DB idempotency claims so retrying the same key succeeds", async () => {
      const { engine, queue, activeRuns, history } = createTestFlowEngine();
      await engine.startFlowWorker();

      try {
        queue.setFailNextEnqueue(new Error("Simulated BullMQ Redis connection refused"));

        await assert.rejects(
          () =>
            engine.startRun({
              userId: "u-comp",
              flow: makeTextFlow("retry-will-succeed"),
              idempotencyKey: "req-retry-1",
            }),
          (err) =>
            err instanceof FlowInfrastructureError &&
            err.code === "FLOW_ENQUEUE_FAILED" &&
            isTransientFlowError(err)
        );

        // Redis live status and idempotency claim are both released
        assert.equal(activeRuns.hasIdempotencyKey("u-comp", "req-retry-1"), false);
        assert.equal(
          Object.values(activeRuns.dump()).some((r) => r.userId === "u-comp"),
          false
        );

        // Failed pending history row was compensated to failed and freed client_idempotency_key
        const failedRows = history.getAllRows().filter((r) => r.user_id === "u-comp");
        assert.equal(failedRows.length, 1);
        assert.equal(failedRows[0].status, "failed");
        assert.equal(failedRows[0].client_idempotency_key, null);

        // Retrying with the EXACT same idempotencyKey now succeeds cleanly
        const retry = await engine.startRun({
          userId: "u-comp",
          flow: makeTextFlow("retry-will-succeed"),
          idempotencyKey: "req-retry-1",
        });
        assert.equal(retry.status, "pending");
        assert.equal(retry.deduplicated, false);
        assert.notEqual(retry.runId, failedRows[0].id);

        await queue.drain();
        const completed = await engine.getStatus({ userId: "u-comp", runId: retry.runId });
        assert.equal(completed.status, "completed");
        assert.deepEqual(completed.finalOutput, { n_text: { text: "retry-will-succeed" } });

        // Subsequent replay deduplicates against the succeeded retry
        const replay = await engine.startRun({
          userId: "u-comp",
          flow: makeTextFlow("retry-will-succeed"),
          idempotencyKey: "req-retry-1",
        });
        assert.deepEqual(replay, { runId: retry.runId, status: "completed", deduplicated: true });
      } finally {
        await engine.stopFlowWorker();
      }
    });

    it("fails with transient FlowInfrastructureError without enqueuing when Redis idempotency claim fails", async () => {
      const { engine, queue, activeRuns } = createTestFlowEngine();
      activeRuns.setFailWrites(true);

      await assert.rejects(
        () =>
          engine.startRun({
            userId: "u-redis-down",
            flow: makeTextFlow("blocked"),
            idempotencyKey: "req-redis-down",
          }),
        (err) => err instanceof FlowInfrastructureError && isTransientFlowError(err)
      );
      assert.equal(queue.getEnqueuedJobs().length, 0);
      activeRuns.setFailWrites(false);
    });
  });

  describe("Slice 4 — getStatus live-first (0 DB reads), race-free transition, TTL expiry & Redis outage fallback", () => {
    const EXPECTED_VIEW_KEYS = [
      "createdAt",
      "currentNode",
      "errorSummary",
      "finalOutput",
      "finishedAt",
      "flowId",
      "isTerminal",
      "nodeSummaries",
      "runId",
      "startedAt",
      "status",
      "totalCostCredits",
      "userId",
    ].sort();

    it("reads ActiveRunsStore with zero Postgres queries while live, deletes live key on completion, and returns identical FlowRunView from history", async () => {
      let releaseGate;
      let markEntered;
      const entered = new Promise((r) => {
        markEntered = r;
      });
      const gate = new Promise((r) => {
        releaseGate = r;
      });

      const { engine, queue, activeRuns, history } = createTestFlowEngine({
        extraNodes: [
          {
            description: {
              name: "test.hold",
              version: 1,
              visibility: "public",
              displayName: "Hold Node",
            },
            paramsSchema: {
              safeParse(v) {
                return { success: true, data: v || {} };
              },
            },
            async execute() {
              markEntered();
              await gate;
              return { kind: "output", outputs: [[{ json: { text: "after-hold" } }]] };
            },
          },
        ],
      });

      await engine.startFlowWorker();
      try {
        const accepted = await engine.startRun({
          userId: "u-live",
          flow: {
            schemaVersion: 1,
            settings: { timeoutSeconds: 60 },
            nodes: [{ id: "n_hold", type: "test.hold", typeVersion: 1, params: {} }],
            connections: {},
          },
        });

        history.resetReadCount();

        // 1. Live pending read hits Redis ONLY (0 Postgres reads)
        const pendingView = await engine.getStatus({ userId: "u-live", runId: accepted.runId });
        assert.equal(history.getReadCount(), 0, "Pending getStatus must not query RunHistoryService");
        assert.equal(pendingView.status, "pending");
        assert.deepEqual(Object.keys(pendingView).sort(), EXPECTED_VIEW_KEYS);

        // Cross-tenant live read throws 404 FlowNotFoundError with 0 Postgres reads
        await assert.rejects(
          () => engine.getStatus({ userId: "u-intruder", runId: accepted.runId }),
          (err) => err instanceof FlowNotFoundError && err.statusCode === 404
        );
        assert.equal(history.getReadCount(), 0);

        // 2. Live running read hits Redis ONLY (0 Postgres reads)
        const drainPromise = queue.drain();
        await entered;
        const runningView = await engine.getStatus({ userId: "u-live", runId: accepted.runId });
        assert.equal(history.getReadCount(), 0, "Running getStatus must not query RunHistoryService");
        assert.equal(runningView.status, "running");
        assert.equal(runningView.currentNode, "n_hold");
        assert.deepEqual(Object.keys(runningView).sort(), EXPECTED_VIEW_KEYS);

        // 3. Complete run -> finishRun persisted -> Redis live key deleted immediately -> getStatus falls back to DB
        releaseGate();
        await drainPromise;
        assert.equal(activeRuns.hasLiveStatus(accepted.runId), false, "Redis live key must be deleted after persisted finishRun");

        const doneView = await engine.getStatus({ userId: "u-live", runId: accepted.runId });
        assert.equal(history.getReadCount(), 1, "Completed getStatus must read full detail from RunHistoryService");
        assert.equal(doneView.status, "completed");
        assert.equal(doneView.isTerminal, true);
        assert.deepEqual(doneView.finalOutput, { n_hold: { text: "after-hold" } });
        assert.equal(doneView.nodeSummaries.n_hold.status, "completed");
        assert.deepEqual(Object.keys(doneView).sort(), EXPECTED_VIEW_KEYS);

        // Cross-tenant read after completion still throws 404 FlowNotFoundError
        await assert.rejects(
          () => engine.getStatus({ userId: "u-intruder", runId: accepted.runId }),
          (err) => err instanceof FlowNotFoundError && err.statusCode === 404
        );
      } finally {
        await engine.stopFlowWorker();
      }
    });

    it("falls back transparently to RunHistoryService on Redis TTL expiry and Redis read outages, and deletes live key on persisted failure", async () => {
      const { engine, clock, queue, activeRuns, history } = createTestFlowEngine();
      await engine.startFlowWorker();

      try {
        // 1. Redis TTL expiry while run is still pending in history
        const pendingRun = await engine.startRun({ userId: "u-ttl", flow: makeTextFlow("pending-ttl") });
        assert.equal(activeRuns.hasLiveStatus(pendingRun.runId), true);

        // Advance past 3600s live status TTL
        clock.advanceBy(3601 * 1000);
        assert.equal(activeRuns.hasLiveStatus(pendingRun.runId), false);

        const afterExpiry = await engine.getStatus({ userId: "u-ttl", runId: pendingRun.runId });
        assert.equal(afterExpiry.status, "pending");
        assert.equal(afterExpiry.runId, pendingRun.runId);
        assert.deepEqual(Object.keys(afterExpiry).sort(), EXPECTED_VIEW_KEYS);

        // 2. Simulated Redis read outage falls back cleanly to RunHistoryService
        const outageRun = await engine.startRun({ userId: "u-outage", flow: makeTextFlow("outage-ok") });
        activeRuns.setFailReads(true);
        const duringOutage = await engine.getStatus({ userId: "u-outage", runId: outageRun.runId });
        assert.equal(duringOutage.status, "pending");
        assert.equal(duringOutage.runId, outageRun.runId);
        await assert.rejects(
          () => engine.getStatus({ userId: "u-other", runId: outageRun.runId }),
          FlowNotFoundError
        );
        activeRuns.setFailReads(false);

        // 3. Persisted failed run also deletes live key immediately and returns errorSummary from history
        const failingRun = await engine.startRun({
          userId: "u-fail",
          flow: makeTextFlow("z".repeat(65_537), "n_too_big"),
        });
        await queue.drain();

        assert.equal(activeRuns.hasLiveStatus(failingRun.runId), false);
        const failView = await engine.getStatus({ userId: "u-fail", runId: failingRun.runId });
        assert.equal(failView.status, "failed");
        assert.equal(failView.isTerminal, true);
        assert.equal(failView.errorSummary.nodeId, "n_too_big");
        assert.equal(failView.nodeSummaries.n_too_big.status, "failed");

        // 4. When a terminal Redis fallback record exists AND durable terminal DB row is available, prefer durable DB row!
        const recoveredId = randomUUID();
        const ts = new Date(clock.now()).toISOString();
        history.seedRow({
          id: recoveredId,
          user_id: "u-prefer-db",
          status: "completed",
          final_output: { n_text: { text: "full-output-from-db" } },
          node_summaries: {
            n_text: { status: "completed", cost: 0, error: null, startedAt: ts, finishedAt: ts },
          },
          started_at: ts,
          finished_at: ts,
          created_at: ts,
        });
        await activeRuns.setLiveStatus(
          recoveredId,
          {
            runId: recoveredId,
            userId: "u-prefer-db",
            flowId: null,
            status: "completed",
            currentNode: null,
            startedAt: ts,
            finishedAt: ts,
            createdAt: ts,
            errorSummary: null,
          },
          300
        );

        const preferred = await engine.getStatus({ userId: "u-prefer-db", runId: recoveredId });
        assert.equal(preferred.status, "completed");
        assert.deepEqual(preferred.finalOutput, { n_text: { text: "full-output-from-db" } });
        assert.equal(preferred.nodeSummaries.n_text.status, "completed");
      } finally {
        await engine.stopFlowWorker();
      }
    });
  });
});
