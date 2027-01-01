import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  createFlowEngineSystem,
  getRun,
  listRuns,
  deleteOldRuns,
  FlowValidationError,
  FlowNotFoundError,
  FlowInfrastructureError,
  isFlowEngineError,
  isTransientFlowError,
} from "#flow-engine/tools";
import { redisConnection } from "#shared/redis";
import { supabaseAdmin } from "#shared/db/supabase.js";
import {
  createFakeClock,
  createInMemoryActiveRunsStore,
  createInMemoryFlowQueue,
  createInMemoryFlowRunRepository,
  createTestFlowEngine,
} from "../../helpers/flowEngineFakes.js";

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

        const worker = await tools.consumeJobs({ concurrency: 3 });
        const accepted = await tools.addJob({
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
        await worker.stop();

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
      const worker = await engine.consumeJobs();

      try {
        // Create 5 runs for user-a (including 2 sharing the exact same created_at timestamp to test id DESC tie-breaker)
        const createdIds = [];
        const r1 = await engine.addJob({ userId: "user-a", flow: makeTextFlow("run-1") });
        createdIds.push(r1.runId);
        clock.advanceBy(1000);
        const r2 = await engine.addJob({ userId: "user-a", flow: makeTextFlow("run-2") });
        const r3 = await engine.addJob({ userId: "user-a", flow: makeTextFlow("run-3") });
        createdIds.push(r2.runId, r3.runId);
        clock.advanceBy(1000);
        const r4 = await engine.addJob({ userId: "user-a", flow: makeTextFlow("run-4") });
        createdIds.push(r4.runId);
        clock.advanceBy(1000);
        const r5 = await engine.addJob({ userId: "user-a", flow: makeTextFlow("run-5") });
        createdIds.push(r5.runId);

        // Interleave a run belonging to user-b
        const other = await engine.addJob({ userId: "user-b", flow: makeTextFlow("private-b") });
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
        await worker.stop();
      }
    });

    it("deleteOldRuns deletes ONLY terminal rows (completed/failed) older than olderThan and preserves pending/running/waiting rows", async () => {
      const { engine, clock, queue, history } = createTestFlowEngine();
      const worker = await engine.consumeJobs();

      try {
        // Old completed run (t = 0)
        const oldCompleted = await engine.addJob({ userId: "u-ret", flow: makeTextFlow("old-ok") });
        await queue.drain();

        // Old failed run (t = +1s)
        clock.advanceBy(1000);
        const oldFailed = await engine.addJob({ userId: "u-ret", flow: makeTextFlow("x".repeat(65_537)) });
        await queue.drain();

        // Old pending run (t = +2s — never drained)
        clock.advanceBy(1000);
        const oldPending = await engine.addJob({ userId: "u-ret", flow: makeTextFlow("still-pending") });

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
        const freshCompleted = await engine.addJob({ userId: "u-ret", flow: makeTextFlow("fresh-ok") });
        // Drain only freshCompleted (leaving oldPending queued) by seeding freshCompleted via real run?
        // Actually drain oldPending? No: put freshCompleted via a dedicated second engine sharing history so oldPending stays pending!
        const freshHarness = createTestFlowEngine({ clock, history });
        const freshWorker = await freshHarness.engine.consumeJobs();
        const realFreshCompleted = await freshHarness.engine.addJob({
          userId: "u-ret",
          flow: makeTextFlow("real-fresh-completed"),
        });
        await freshHarness.queue.drain();
        await freshWorker.stop();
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
        await worker.stop();
      }
    });

    it("wraps raw repository errors in transient 503 FlowInfrastructureError and maps non-UUID / 22P02 lookups cleanly to 404 FlowNotFoundError", async () => {
      // Part A: Raw unexpected repository errors on read/delete paths wrap into FlowInfrastructureError (503, transient)
      const { engine, history } = createTestFlowEngine();
      const rawPgErr = { code: "08006", message: "connection failure" };

      history.setFailOnOperation("findById", rawPgErr);
      await assert.rejects(
        () => engine.getRun({ userId: "u-err", runId: randomUUID() }),
        (err) =>
          err instanceof FlowInfrastructureError &&
          err.statusCode === 503 &&
          err.kind === "transient" &&
          isFlowEngineError(err) &&
          isTransientFlowError(err)
      );

      history.setFailOnOperation("findById", rawPgErr);
      await assert.rejects(
        () => engine.getStatus({ userId: "u-err", runId: randomUUID() }),
        (err) =>
          err instanceof FlowInfrastructureError &&
          err.statusCode === 503 &&
          err.kind === "transient" &&
          isFlowEngineError(err) &&
          isTransientFlowError(err)
      );

      history.setFailOnOperation("listByUser", rawPgErr);
      await assert.rejects(
        () => engine.listRuns({ userId: "u-err" }),
        (err) =>
          err instanceof FlowInfrastructureError &&
          err.statusCode === 503 &&
          err.kind === "transient" &&
          isFlowEngineError(err) &&
          isTransientFlowError(err)
      );

      history.setFailOnOperation("deleteTerminalOlderThan", rawPgErr);
      await assert.rejects(
        () => engine.deleteOldRuns({ olderThan: "2026-12-24T00:00:00.000Z" }),
        (err) =>
          err instanceof FlowInfrastructureError &&
          err.statusCode === 503 &&
          err.kind === "transient" &&
          isFlowEngineError(err) &&
          isTransientFlowError(err)
      );

      // Part B: Real SupabaseFlowRunRepository short-circuits non-UUID runId and maps Postgres 22P02 to 404 FlowNotFoundError
      let dbCalls = 0;
      let nextDbError = null;
      const origFrom = supabaseAdmin.from;
      supabaseAdmin.from = () => {
        dbCalls += 1;
        const chain = {
          select() {
            return chain;
          },
          eq() {
            return chain;
          },
          in() {
            return chain;
          },
          delete() {
            return chain;
          },
          async maybeSingle() {
            return { data: null, error: nextDbError };
          },
        };
        return chain;
      };

      try {
        const realRepoEngine = createFlowEngineSystem({
          queue: createInMemoryFlowQueue(),
          activeRuns: createInMemoryActiveRunsStore(),
        });

        // 1. Non-UUID runId short-circuits before querying Postgres -> 404 FlowNotFoundError with 0 DB calls
        await assert.rejects(
          () => realRepoEngine.getRun({ userId: "u-uuid", runId: "non-existent-run" }),
          (err) => err instanceof FlowNotFoundError && err.statusCode === 404 && err.kind === "permanent"
        );
        await assert.rejects(
          () => realRepoEngine.getStatus({ userId: "u-uuid", runId: "non-existent-run" }),
          (err) => err instanceof FlowNotFoundError && err.statusCode === 404 && err.kind === "permanent"
        );
        assert.equal(dbCalls, 0, "Non-UUID runId must short-circuit without issuing a Postgres query");

        // 2. Valid UUID that still triggers Postgres 22P02 -> maps cleanly to 404 FlowNotFoundError
        nextDbError = { code: "22P02", message: "invalid input syntax for type uuid" };
        await assert.rejects(
          () => realRepoEngine.getRun({ userId: "u-uuid", runId: randomUUID() }),
          (err) => err instanceof FlowNotFoundError && err.statusCode === 404 && err.kind === "permanent"
        );
        assert.equal(dbCalls, 1);

        // 3. Valid UUID with unexpected Postgres error -> wraps cleanly in transient 503 FlowInfrastructureError
        nextDbError = { code: "08006", message: "connection failure" };
        await assert.rejects(
          () => realRepoEngine.getRun({ userId: "u-uuid", runId: randomUUID() }),
          (err) =>
            err instanceof FlowInfrastructureError &&
            err.statusCode === 503 &&
            err.kind === "transient" &&
            isFlowEngineError(err) &&
            isTransientFlowError(err)
        );
      } finally {
        supabaseAdmin.from = origFrom;
      }
    });
  });

  describe("Slice 2 — 64 KB final_output cap, zero-prompt/input/intermediate audit, and write-failure resilience", () => {
    it("caps multi-leaf fan-out core.text final_output > 65,536 UTF-8 bytes and stores zero $trigger or intermediate payloads", async () => {
      const { engine, queue, history } = createTestFlowEngine();
      const worker = await engine.consumeJobs();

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

        const accepted = await engine.addJob({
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
        await worker.stop();
      }
    });

    it("preserves legitimate terminal domain keys (prompt, input, params) while stripping internal $trigger/$json/$node/$input, prototype keys, and intermediate payloads (H6)", async () => {
      const { engine, queue, history } = createTestFlowEngine({
        extraNodes: [
          {
            description: {
              name: "test.terminal_dto",
              version: 1,
              displayName: "Terminal DTO Node",
            },
            paramsSchema: {
              safeParse(v) {
                return { success: true, data: v || {} };
              },
            },
            async execute() {
              const out = JSON.parse(
                '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","__defineGetter__":"bad","__lookupGetter__":"bad","__defineSetter__":"bad","__lookupSetter__":"bad"}'
              );
              out.text = "safe-terminal-text";
              out.$trigger = { leaked: "INTERNAL_TRIGGER_LEAK" };
              out.$json = { leaked: "INTERNAL_JSON_LEAK" };
              out.$node = { leaked: "INTERNAL_NODE_LEAK" };
              out.$input = { leaked: "INTERNAL_INPUT_LEAK" };
              out.prompt = "A serene sunset over mountains";
              out.systemPrompt = "You are helpful";
              out.input = { aspect_ratio: "16:9" };
              out.params = { steps: 20 };
              out.nested = {
                ok: true,
                prompt: "nested-prompt-ok",
                $trigger: "NESTED_TRIGGER_LEAK",
              };
              return { kind: "output", outputs: [[{ json: out }]] };
            },
          },
        ],
      });

      const worker = await engine.consumeJobs();
      try {
        const flow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            { id: "n_mid", type: "core.text", typeVersion: 1, params: { text: "MID_ONLY_{{ $trigger.k }}" } },
            { id: "n_end", type: "test.terminal_dto", typeVersion: 1, params: {} },
          ],
          connections: {
            n_mid: { main: [[{ node: "n_end", type: "main", index: 0 }]] },
          },
        };

        const accepted = await engine.addJob({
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
          "INTERNAL_TRIGGER_LEAK",
          "INTERNAL_JSON_LEAK",
          "INTERNAL_NODE_LEAK",
          "INTERNAL_INPUT_LEAK",
          "NESTED_TRIGGER_LEAK",
        ]) {
          assert.equal(serializedRow.includes(forbidden), false, `Persisted row must not contain "${forbidden}"`);
        }

        for (const protoKey of [
          "__proto__",
          "constructor",
          "prototype",
          "__defineGetter__",
          "__lookupGetter__",
          "__defineSetter__",
          "__lookupSetter__",
        ]) {
          assert.equal(Object.prototype.hasOwnProperty.call(rawRow.final_output.n_end, protoKey), false);
        }

        assert.deepEqual(rawRow.final_output, {
          n_end: {
            text: "safe-terminal-text",
            prompt: "A serene sunset over mountains",
            systemPrompt: "You are helpful",
            input: { aspect_ratio: "16:9" },
            params: { steps: 20 },
            nested: { ok: true, prompt: "nested-prompt-ok" },
          },
        });

        // Also verify core.prepare_prompt@1 terminal prompt survives 1:1 in getRun()
        const prepAccepted = await engine.addJob({
          userId: "u-strip",
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_prep",
                type: "core.prepare_prompt",
                typeVersion: 1,
                params: { prompt: "Cinematic portrait in rain" },
              },
            ],
            connections: {},
          },
        });
        await queue.drain();
        const prepRun = await engine.getRun({ userId: "u-strip", runId: prepAccepted.runId });
        assert.equal(prepRun.finalOutput.n_prep.prompt, "Cinematic portrait in rain");
      } finally {
        await worker.stop();
      }
    });

    it("preserves non-cyclic shared object references in terminal final_output while safely breaking cycles and dropping prototype keys", async () => {
      const { engine, queue, history } = createTestFlowEngine({
        extraNodes: [
          {
            description: {
              name: "test.shared_ref",
              version: 1,
              displayName: "Shared Ref Node",
            },
            paramsSchema: { safeParse: (v) => ({ success: true, data: v || {} }) },
            async execute() {
              const meta = { tag: "shared-v1", $trigger: "STRIP_ME" };
              const cyclic = { label: "cycle-root" };
              cyclic.self = cyclic;
              const payload = JSON.parse('{"__proto__":{"polluted":true},"safe":"ok"}');
              payload.a = meta;
              payload.b = meta;
              payload.arr = [meta, meta];
              payload.cyclic = cyclic;
              return { kind: "output", outputs: [[{ json: payload }]] };
            },
          },
        ],
      });

      const worker = await engine.consumeJobs({ sweepIntervalMs: 0, runInitialSweep: false });
      try {
        const accepted = await engine.addJob({
          userId: "u-shared-ref",
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_shared", type: "test.shared_ref", typeVersion: 1, params: {} }],
            connections: {},
          },
        });
        await queue.drain();

        const view = await engine.getRun({ userId: "u-shared-ref", runId: accepted.runId });
        assert.equal(view.status, "completed");
        assert.deepEqual(view.finalOutput.n_shared.a, { tag: "shared-v1" });
        assert.deepEqual(view.finalOutput.n_shared.b, { tag: "shared-v1" }, "Second shared reference must not collapse to null");
        assert.deepEqual(view.finalOutput.n_shared.arr, [{ tag: "shared-v1" }, { tag: "shared-v1" }]);
        assert.deepEqual(view.finalOutput.n_shared.cyclic, { label: "cycle-root", self: null });
        assert.equal(view.finalOutput.n_shared.safe, "ok");
        assert.equal(({}).polluted, undefined, "Object.prototype must never be polluted");
        assert.equal(
          Object.prototype.hasOwnProperty.call(history.getRawRow(accepted.runId).final_output.n_shared, "__proto__"),
          false
        );
      } finally {
        await worker.stop();
      }
    });

    it("retries transient finalizeRun failures 3 times, reconciles 3600s terminal fallback via sweepNow, and never retries permanent DB errors (H7)", async () => {
      const { engine, clock, queue, activeRuns, history } = createTestFlowEngine();
      const worker = await engine.consumeJobs({ sweepIntervalMs: 0, runInitialSweep: false });

      try {
        // 1. One-shot transient DB blip recovers automatically on attempt 2 with full finalOutput persisted
        history.resetOpCounts();
        history.setFailOnOperation("finalizeRun", new Error("One-shot Postgres connection reset"));
        const blipRun = await engine.addJob({
          userId: "u-blip",
          flow: makeTextFlow("RECOVERED_FULL_OUTPUT", "n_blip"),
        });
        await queue.drain();

        assert.equal(history.getOpCounts().finalizeRun, 2, "Transient 1-shot blip must succeed on retry attempt 2");
        const blipView = await engine.getRun({ userId: "u-blip", runId: blipRun.runId });
        assert.equal(blipView.status, "completed");
        assert.deepEqual(blipView.finalOutput, { n_blip: { text: "RECOVERED_FULL_OUTPUT" } });
        assert.equal(activeRuns.hasLiveStatus(blipRun.runId), false);

        // 2. Permanent Postgres constraint/syntax error (22P02) is NOT retried (1 attempt only)
        history.resetOpCounts();
        history.setFailOnOperation("finalizeRun", () =>
          Object.assign(new Error("invalid input syntax for type uuid"), { code: "22P02" })
        );
        const permFail = await engine.addJob({
          userId: "u-perm-db",
          flow: makeTextFlow("perm-fail"),
        });
        await queue.drain();
        assert.equal(history.getOpCounts().finalizeRun, 1, "Permanent 22P02 DB error must not retry");
        history.setFailOnOperation("finalizeRun", null);

        // 3. Persistent finalizeRun failure across all 3 tries keeps 3600s zero-output Redis fallback
        //    and reconciles cleanly to completed (never FLOW_RUN_STUCK_TIMEOUT) once DB recovers!
        history.resetOpCounts();
        history.setFailOnOperation(
          "finalizeRun",
          () => new Error("Simulated Postgres connection reset on finalizeRun")
        );

        const accepted = await engine.addJob({
          userId: "u-res",
          flow: makeTextFlow("SENSITIVE_OUTPUT_SHOULD_NOT_BE_IN_REDIS"),
          input: { triggerTag: "TRIGGER_PAYLOAD_SHOULD_NOT_BE_IN_REDIS" },
        });
        await queue.drain();

        assert.equal(history.getOpCounts().finalizeRun, 3, "Must attempt 1 initial + 2 transient retries");
        assert.equal(history.getRawRow(accepted.runId).status, "running");
        assert.equal(activeRuns.hasLiveStatus(accepted.runId), true);
        assert.ok(
          activeRuns.getLiveTtlMs(accepted.runId) <= 7_200_000 &&
          activeRuns.getLiveTtlMs(accepted.runId) > 3_600_000,
          "Terminal fallback TTL must be 7200s (longer than 60m pending threshold)"
        );

        // Redis terminal record must contain ZERO prompts, inputs, or outputs
        const rawRedis = activeRuns.getLiveRaw(accepted.runId);
        const serializedRedis = JSON.stringify(rawRedis);
        assert.equal(serializedRedis.includes("SENSITIVE_OUTPUT_SHOULD_NOT_BE_IN_REDIS"), false);
        assert.equal(serializedRedis.includes("TRIGGER_PAYLOAD_SHOULD_NOT_BE_IN_REDIS"), false);

        // Restore Postgres, advance past 30m stuck-running threshold (< 60m fallback TTL), and run sweepNow()
        history.setFailOnOperation("finalizeRun", null);
        clock.advanceBy(31 * 60 * 1000);
        const swept = await worker.sweepNow();
        assert.equal(swept.runIds.includes(accepted.runId), false, "Reconciled run must NOT be marked stuck");
        const reconciledDb = await engine.getRun({ userId: "u-res", runId: accepted.runId });
        assert.equal(reconciledDb.status, "completed", "Stuck-running sweep must reconcile live completed state");
        assert.equal(reconciledDb.errorSummary, null);
        assert.equal(activeRuns.hasLiveStatus(accepted.runId), false);
      } finally {
        await worker.stop();
      }
    });

    it("swallows finalizeRun DB failures, keeps zero-output Redis fallback, and degrades getStatus cleanly while DB row stays stale-running", async () => {
      const { engine, queue, activeRuns, history } = createTestFlowEngine();
      const worker = await engine.consumeJobs();

      try {
        history.setFailOnOperation(
          "finalizeRun",
          () => new Error("Simulated Postgres connection reset on finalizeRun")
        );

        const accepted = await engine.addJob({
          userId: "u-res",
          flow: makeTextFlow("SENSITIVE_OUTPUT_SHOULD_NOT_BE_IN_REDIS"),
          input: { triggerTag: "TRIGGER_PAYLOAD_SHOULD_NOT_BE_IN_REDIS" },
        });
        await queue.drain();

        assert.equal(history.getRawRow(accepted.runId).status, "running");
        assert.equal(activeRuns.hasLiveStatus(accepted.runId), true);
        assert.ok(activeRuns.getLiveTtlMs(accepted.runId) <= 7_200_000, "Terminal fallback TTL must be <= 7200s");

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
        await worker.stop();
      }
    });

    it("preserves short-TTL terminal Redis fallback when insertRun and markRunning fail transiently and finalizeRun updates 0 rows after DB recovery", async () => {
      const { engine, queue, activeRuns, history } = createTestFlowEngine();
      const worker = await engine.consumeJobs();

      try {
        // Both insertRun (intake) and markRunning (worker start) fail transiently, leaving 0 DB rows.
        // Postgres recovers before finalizeRun, which returns null (0 rows updated) without throwing.
        history.setFailOnOperation("insertRun", new Error("Simulated transient Postgres outage at intake"));
        history.setFailOnOperation("markRunning", new Error("Simulated transient Postgres outage at markRunning"));

        const accepted = await engine.addJob({
          userId: "u-zero-row",
          flow: makeTextFlow("completed-with-no-db-row"),
        });
        assert.equal(history.getRawRow(accepted.runId), null, "No DB row exists after insertRun outage");

        await queue.drain();

        // Still 0 DB rows, so finishRun MUST report persisted: false and preserve short-TTL Redis terminal fallback!
        assert.equal(history.getRawRow(accepted.runId), null);
        assert.equal(
          activeRuns.hasLiveStatus(accepted.runId),
          true,
          "Redis terminal fallback must be preserved when finalizeRun updates 0 rows"
        );
        assert.ok(activeRuns.getLiveTtlMs(accepted.runId) <= 7_200_000, "Terminal fallback TTL must be <= 7200s");

        const statusView = await engine.getStatus({ userId: "u-zero-row", runId: accepted.runId });
        assert.equal(statusView.status, "completed");
        assert.equal(statusView.isTerminal, true);
        assert.equal(statusView.runId, accepted.runId);
      } finally {
        await worker.stop();
      }
    });

    it("prevents a late worker finishing past 30m from overwriting a FLOW_RUN_STUCK_TIMEOUT row back to completed", async () => {
      let releaseNode;
      let markEntered;
      const entered = new Promise((r) => {
        markEntered = r;
      });
      const gate = new Promise((r) => {
        releaseNode = r;
      });

      const { engine, clock, queue, history } = createTestFlowEngine({
        extraNodes: [
          {
            description: {
              name: "test.late",
              version: 1,
              displayName: "Late Node",
            },
            paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
            async execute() {
              markEntered();
              await gate;
              return { kind: "output", outputs: [[{ json: { text: "late-result" } }]] };
            },
          },
        ],
      });

      const worker = await engine.consumeJobs({ sweepIntervalMs: 0, runInitialSweep: false });
      try {
        const accepted = await engine.addJob({
          userId: "u-late",
          flow: {
            schemaVersion: 1,
            settings: { timeoutSeconds: 1800 },
            nodes: [{ id: "n_late", type: "test.late", typeVersion: 1, params: {} }],
            connections: {},
          },
        });

        const drainPromise = queue.drain();
        await entered;

        // Sweeper runs after 31 minutes and marks the stuck running row failed (FLOW_RUN_STUCK_TIMEOUT).
        clock.advanceBy(31 * 60 * 1000);
        const swept = await worker.sweepNow();
        assert.deepEqual(swept, { sweptCount: 1, runIds: [accepted.runId] });

        // Late worker finishes after sweeper timeout -> finalizeRun MUST NOT flip terminal row back to completed.
        releaseNode();
        await drainPromise;

        const rawRow = history.getRawRow(accepted.runId);
        assert.equal(rawRow.status, "failed", "Late worker must not overwrite terminal failed DB row");
        assert.equal(rawRow.error_summary.code, "FLOW_RUN_STUCK_TIMEOUT");

        const runView = await engine.getRun({ userId: "u-late", runId: accepted.runId });
        assert.equal(runView.status, "failed");
        assert.equal(runView.errorSummary.code, "FLOW_RUN_STUCK_TIMEOUT");

        const statusView = await engine.getStatus({ userId: "u-late", runId: accepted.runId });
        assert.equal(statusView.status, "failed");
        assert.equal(statusView.errorSummary.code, "FLOW_RUN_STUCK_TIMEOUT");
      } finally {
        await worker.stop();
      }
    });
  });

  describe("Slice 3 — Dual-layer (userId, idempotencyKey) deduplication, validation & enqueue compensation", () => {
    it("rejects malformed idempotencyKey synchronously with permanent FlowValidationError and zero side effects", async () => {
      const { engine, queue, activeRuns, history } = createTestFlowEngine();

      for (const badKey of ["", "   ", "\t\n", "k".repeat(256), 123, { key: "x" }, true]) {
        await assert.rejects(
          () => engine.addJob({ userId: "u-bad-key", flow: makeTextFlow(), idempotencyKey: badKey }),
          (err) => err instanceof FlowValidationError && err.kind === "permanent" && !isTransientFlowError(err)
        );
      }

      assert.equal(queue.getEnqueuedJobs().length, 0);
      assert.deepEqual(activeRuns.dump(), {});
      assert.deepEqual(history.getAllRows(), []);

      // Boundary: exact 255-char key is accepted
      const accepted = await engine.addJob({
        userId: "u-ok-key",
        flow: makeTextFlow("boundary-ok"),
        idempotencyKey: "k".repeat(255),
      });
      assert.equal(accepted.status, "pending");
      assert.equal(accepted.deduplicated, false);
    });

    it("deduplicates concurrent calls, post-completion replays, and post-TTL replays while keeping tenants isolated", async () => {
      const { engine, clock, queue, activeRuns } = createTestFlowEngine();
      const worker = await engine.consumeJobs();

      try {
        // 1. Concurrent calls with identical (userId, idempotencyKey)
        const [a, b] = await Promise.all([
          engine.addJob({ userId: "u-idem", flow: makeTextFlow("once"), idempotencyKey: "req-conc-1" }),
          engine.addJob({ userId: "u-idem", flow: makeTextFlow("once"), idempotencyKey: "req-conc-1" }),
        ]);

        assert.equal(a.runId, b.runId);
        assert.deepEqual([a.deduplicated, b.deduplicated].sort(), [false, true]);
        assert.equal(queue.getEnqueuedJobs().length, 1, "Must enqueue exactly one job for concurrent duplicates");

        // Drain to completion
        await queue.drain();

        // 2. Post-completion replay while Redis idempotency key is still alive
        const afterDone = await engine.addJob({
          userId: "u-idem",
          flow: makeTextFlow("once"),
          idempotencyKey: "req-conc-1",
        });
        assert.deepEqual(afterDone, { runId: a.runId, status: "completed", queued: false, deduplicated: true });
        assert.equal(queue.getEnqueuedJobs().length, 1);

        // 3. Advance clock past 24h Redis idempotency TTL -> durable history catches the replay
        clock.advanceBy(25 * 60 * 60 * 1000);
        assert.equal(activeRuns.hasIdempotencyKey("u-idem", "req-conc-1"), false);

        const afterTtl = await engine.addJob({
          userId: "u-idem",
          flow: makeTextFlow("once"),
          idempotencyKey: "req-conc-1",
        });
        assert.deepEqual(afterTtl, { runId: a.runId, status: "completed", queued: false, deduplicated: true });
        assert.equal(queue.getEnqueuedJobs().length, 1);

        // 4. Different user with the exact same idempotencyKey gets an independent fresh run
        const otherTenant = await engine.addJob({
          userId: "u-other",
          flow: makeTextFlow("other-user"),
          idempotencyKey: "req-conc-1",
        });
        assert.notEqual(otherTenant.runId, a.runId);
        assert.equal(otherTenant.status, "pending");
        assert.equal(otherTenant.deduplicated, false);
        assert.equal(queue.getEnqueuedJobs().length, 2);
      } finally {
        await worker.stop();
      }
    });

    it("recovers cleanly from a Postgres 23505 unique conflict race without enqueuing a duplicate job", async () => {
      const { engine, queue, activeRuns, history } = createTestFlowEngine();
      const worker = await engine.consumeJobs();

      try {
        const first = await engine.addJob({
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

        const racer = await engine.addJob({
          userId: "u-race",
          flow: makeTextFlow("loser"),
          idempotencyKey: "req-23505",
        });
        assert.deepEqual(racer, { runId: first.runId, status: "completed", queued: false, deduplicated: true });
        assert.equal(queue.getEnqueuedJobs().length, 1, "Must never enqueue a duplicate job on 23505 race");
        assert.deepEqual(activeRuns.dump(), {}, "Speculative live status must be cleaned up after 23505 recovery");
      } finally {
        await worker.stop();
      }
    });

    it("compensates enqueue failure by releasing Redis & DB idempotency claims so retrying the same key succeeds", async () => {
      const { engine, queue, activeRuns, history } = createTestFlowEngine();
      const worker = await engine.consumeJobs();

      try {
        queue.setFailNextEnqueue(new Error("Simulated BullMQ Redis connection refused"));

        await assert.rejects(
          () =>
            engine.addJob({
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
        const retry = await engine.addJob({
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
        const replay = await engine.addJob({
          userId: "u-comp",
          flow: makeTextFlow("retry-will-succeed"),
          idempotencyKey: "req-retry-1",
        });
        assert.deepEqual(replay, { runId: retry.runId, status: "completed", queued: false, deduplicated: true });
      } finally {
        await worker.stop();
      }
    });

    it("fails with transient FlowInfrastructureError without enqueuing when Redis idempotency claim fails", async () => {
      const { engine, queue, activeRuns } = createTestFlowEngine();
      activeRuns.setFailWrites(true);

      await assert.rejects(
        () =>
          engine.addJob({
            userId: "u-redis-down",
            flow: makeTextFlow("blocked"),
            idempotencyKey: "req-redis-down",
          }),
        (err) => err instanceof FlowInfrastructureError && isTransientFlowError(err)
      );
      assert.equal(queue.getEnqueuedJobs().length, 0);
      activeRuns.setFailWrites(false);
    });

    it("never returns runId: null when claimIdempotency returns existingRunId: null (falls back to history or throws 503 FLOW_IDEMPOTENCY_RACE_UNRESOLVED)", async () => {
      // Case A: No durable row in history -> must throw 503 transient FLOW_IDEMPOTENCY_RACE_UNRESOLVED
      const h1 = createTestFlowEngine();
      const nullRaceActiveRuns = {
        ...h1.activeRuns,
        async getIdempotency() {
          return null;
        },
        async claimIdempotency() {
          return { claimed: false, existingRunId: null };
        },
      };
      const engineNoHistory = createFlowEngineSystem({
        clock: h1.clock,
        queue: h1.queue,
        activeRuns: nullRaceActiveRuns,
        history: h1.history,
      });

      await assert.rejects(
        () =>
          engineNoHistory.addJob({
            userId: "u-null-race",
            flow: makeTextFlow("x"),
            idempotencyKey: "req-null-race-1",
          }),
        (err) =>
          err instanceof FlowInfrastructureError &&
          err.code === "FLOW_IDEMPOTENCY_RACE_UNRESOLVED" &&
          err.statusCode === 503 &&
          isTransientFlowError(err)
      );
      assert.equal(h1.queue.getEnqueuedJobs().length, 0);

      // Case B: Pre-check saw transient miss, claimIdempotency returned { claimed: false, existingRunId: null },
      // fallback findByIdempotencyKey finds durable row -> returns real runId (never null) and rebinds atomically!
      const h2 = createTestFlowEngine();
      const existingId = randomUUID();
      const ts = new Date(h2.clock.now()).toISOString();
      h2.history.seedRow({
        id: existingId,
        user_id: "u-null-race-2",
        client_idempotency_key: "req-null-race-2",
        status: "completed",
        started_at: ts,
        finished_at: ts,
        created_at: ts,
      });

      let lookupAttempts = 0;
      h2.history.setFailOnOperation("findByIdempotencyKey", () => {
        lookupAttempts += 1;
        return lookupAttempts === 1 ? new Error("transient pre-check miss") : null;
      });

      let setIdemCalls = 0;
      let releaseIdemCalls = 0;
      const raceStore = {
        ...h2.activeRuns,
        async getIdempotency() {
          return null;
        },
        async claimIdempotency() {
          return { claimed: false, existingRunId: null };
        },
        async setIdempotency(userId, key, runId, ttl) {
          setIdemCalls += 1;
          if (typeof h2.activeRuns.setIdempotency === "function") {
            return h2.activeRuns.setIdempotency(userId, key, runId, ttl);
          }
        },
        async releaseIdempotency(userId, key, expectedRunId) {
          releaseIdemCalls += 1;
          return h2.activeRuns.releaseIdempotency(userId, key, expectedRunId);
        },
      };
      const engineWithHistory = createFlowEngineSystem({
        clock: h2.clock,
        queue: h2.queue,
        activeRuns: raceStore,
        history: h2.history,
      });

      const resolved = await engineWithHistory.addJob({
        userId: "u-null-race-2",
        flow: makeTextFlow("x"),
        idempotencyKey: "req-null-race-2",
      });
      assert.deepEqual(resolved, { runId: existingId, status: "completed", queued: false, deduplicated: true });
      assert.equal(setIdemCalls, 1, "Must rebind atomically via setIdempotency");
      assert.equal(releaseIdemCalls, 0, "Must NOT use non-atomic DEL + SET NX to rebind");
    });

    it("prevents phantom runId on concurrent post-TTL replays and rebinds Redis atomically via SET EX", async () => {
      const clock = createFakeClock();
      const queue = createInMemoryFlowQueue();
      const baseHistory = createInMemoryFlowRunRepository({ clock });

      // Wrap findByIdempotencyKey with a tiny async delay so two concurrent post-TTL callers overlap in flight
      let delayLookup = false;
      const delayedHistory = {
        ...baseHistory,
        async findByIdempotencyKey(args) {
          if (delayLookup) {
            await new Promise((r) => setTimeout(r, 15));
          }
          return baseHistory.findByIdempotencyKey(args);
        },
      };

      const { engine, activeRuns } = createTestFlowEngine({ clock, queue, history: delayedHistory });
      const worker = await engine.consumeJobs({ sweepIntervalMs: 0, runInitialSweep: false });

      try {
        const original = await engine.addJob({
          userId: "u-post-ttl",
          flow: makeTextFlow("durable-original"),
          idempotencyKey: "req-post-ttl-conc",
        });
        await queue.drain();

        // Advance past 24h Redis idempotency TTL while original row stays in Postgres
        clock.advanceBy(25 * 60 * 60 * 1000);
        assert.equal(activeRuns.hasIdempotencyKey("u-post-ttl", "req-post-ttl-conc"), false);

        let setIdemCount = 0;
        let releaseCount = 0;
        const origSetIdem = activeRuns.setIdempotency;
        const origRelease = activeRuns.releaseIdempotency;
        activeRuns.setIdempotency = async (...args) => {
          setIdemCount += 1;
          return origSetIdem?.(...args);
        };
        activeRuns.releaseIdempotency = async (...args) => {
          releaseCount += 1;
          return origRelease(...args);
        };

        delayLookup = true;
        const [r1, r2] = await Promise.all([
          engine.addJob({
            userId: "u-post-ttl",
            flow: makeTextFlow("replay-1"),
            idempotencyKey: "req-post-ttl-conc",
          }),
          engine.addJob({
            userId: "u-post-ttl",
            flow: makeTextFlow("replay-2"),
            idempotencyKey: "req-post-ttl-conc",
          }),
        ]);

        // BOTH concurrent callers MUST receive the exact original durable runId — zero phantom runId!
        assert.deepEqual(r1, { runId: original.runId, status: "completed", queued: false, deduplicated: true });
        assert.deepEqual(r2, { runId: original.runId, status: "completed", queued: false, deduplicated: true });
        assert.equal(queue.getEnqueuedJobs().length, 1);
        assert.ok(setIdemCount >= 1, "Post-TTL replay must rebind via atomic setIdempotency");
        assert.equal(releaseCount, 0, "Post-TTL rebind must NOT call releaseIdempotency (DEL)");
      } finally {
        await worker.stop();
      }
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

      const worker = await engine.consumeJobs();
      try {
        const accepted = await engine.addJob({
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
        await worker.stop();
      }
    });

    it("falls back transparently to RunHistoryService on Redis TTL expiry and Redis read outages, and deletes live key on persisted failure", async () => {
      const { engine, clock, queue, activeRuns, history } = createTestFlowEngine();
      const worker = await engine.consumeJobs();

      try {
        // 1. Redis TTL expiry while run is still pending in history
        const pendingRun = await engine.addJob({ userId: "u-ttl", flow: makeTextFlow("pending-ttl") });
        assert.equal(activeRuns.hasLiveStatus(pendingRun.runId), true);

        // Advance past 3600s live status TTL
        clock.advanceBy(3601 * 1000);
        assert.equal(activeRuns.hasLiveStatus(pendingRun.runId), false);

        const afterExpiry = await engine.getStatus({ userId: "u-ttl", runId: pendingRun.runId });
        assert.equal(afterExpiry.status, "pending");
        assert.equal(afterExpiry.runId, pendingRun.runId);
        assert.deepEqual(Object.keys(afterExpiry).sort(), EXPECTED_VIEW_KEYS);

        // 2. Simulated Redis read outage falls back cleanly to RunHistoryService
        const outageRun = await engine.addJob({ userId: "u-outage", flow: makeTextFlow("outage-ok") });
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
        const failingRun = await engine.addJob({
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
        await worker.stop();
      }
    });

    it("refreshes 3600s live TTL on running/onNodeStart and executes Redis updateLiveStatus atomically via Lua EVAL without resurrecting expired keys", async () => {
      let releaseNode;
      let markEntered;
      const entered = new Promise((r) => {
        markEntered = r;
      });
      const gate = new Promise((r) => {
        releaseNode = r;
      });

      const holdNode = {
        description: { name: "test.ttl_hold", version: 1, displayName: "TTL Hold" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          markEntered();
          await gate;
          return { kind: "output", outputs: [[{ json: { text: "ok" } }]] };
        },
      };

      // Part A: Verify flowWorker passes 3600s TTL refresh on running & onNodeStart
      const { engine, clock, queue, activeRuns } = createTestFlowEngine({ extraNodes: [holdNode] });
      const worker = await engine.consumeJobs({ sweepIntervalMs: 0, runInitialSweep: false });
      try {
        const accepted = await engine.addJob({
          userId: "u-ttl-refresh",
          flow: {
            schemaVersion: 1,
            settings: { timeoutSeconds: 1800 },
            nodes: [{ id: "n_hold", type: "test.ttl_hold", typeVersion: 1, params: {} }],
            connections: {},
          },
        });

        // Simulate run sitting in queue for 35 minutes before worker picks it up
        clock.advanceBy(35 * 60 * 1000);
        assert.equal(activeRuns.getLiveTtlMs(accepted.runId), 25 * 60 * 1000);

        const drainPromise = queue.drain();
        await entered;

        // Worker running + onNodeStart updates MUST refresh TTL back to full 3600s
        assert.equal(
          activeRuns.getLiveTtlMs(accepted.runId),
          3600 * 1000,
          "flowWorker must refresh live key TTL to 3600s on running / onNodeStart"
        );

        releaseNode();
        await drainPromise;
      } finally {
        await worker.stop();
      }

      // Part B: Verify production RedisActiveRunsAdapter uses a single atomic Lua EVAL (no separate exists/hset)
      // and is a strict no-op when the key is missing/expired (zero TTL-less zombie resurrection).
      const hashes = new Map();
      const strings = new Map();
      const ttls = new Map();
      const evalCalls = [];
      let nonAtomicExistsCalls = 0;
      let nonAtomicHsetCalls = 0;

      const origMulti = redisConnection.multi;
      const origHset = redisConnection.hset;
      const origExpire = redisConnection.expire;
      const origExists = redisConnection.exists;
      const origHgetall = redisConnection.hgetall;
      const origDel = redisConnection.del;
      const origEval = redisConnection.eval;
      const origGet = redisConnection.get;
      const origSet = redisConnection.set;

      redisConnection.multi = () => {
        const ops = [];
        const tx = {
          hset(key, fields) {
            ops.push(() => {
              const cur = hashes.get(key) || {};
              hashes.set(key, { ...cur, ...fields });
            });
            return tx;
          },
          expire(key, sec) {
            ops.push(() => {
              if (hashes.has(key)) ttls.set(key, sec);
            });
            return tx;
          },
          async exec() {
            for (const op of ops) op();
            return ops.map(() => [null, "OK"]);
          },
        };
        return tx;
      };
      redisConnection.exists = async () => {
        nonAtomicExistsCalls += 1;
        return 1;
      };
      redisConnection.hset = async () => {
        nonAtomicHsetCalls += 1;
        return 1;
      };
      redisConnection.expire = async (key, sec) => {
        if (hashes.has(key)) ttls.set(key, sec);
        return 1;
      };
      redisConnection.hgetall = async (key) => (hashes.has(key) ? { ...hashes.get(key) } : {});
      redisConnection.get = async (key) => (strings.has(key) ? strings.get(key) : null);
      redisConnection.set = async (key, value) => {
        strings.set(key, String(value));
        return "OK";
      };
      redisConnection.del = async (key) => {
        hashes.delete(key);
        strings.delete(key);
        ttls.delete(key);
        return 1;
      };
      redisConnection.eval = async (script, numKeys, key, ttlArg, ...kvArgs) => {
        evalCalls.push({ script, numKeys, key, ttlArg, kvArgs });
        if (!hashes.has(key)) return 0;
        const cur = hashes.get(key);
        for (let i = 0; i < kvArgs.length; i += 2) {
          cur[kvArgs[i]] = kvArgs[i + 1];
        }
        const ttl = Number(ttlArg);
        if (Number.isFinite(ttl) && ttl > 0) {
          ttls.set(key, ttl);
        }
        return 1;
      };

      try {
        let releaseGate2;
        let markEntered2;
        const entered2 = new Promise((r) => {
          markEntered2 = r;
        });
        const gate2 = new Promise((r) => {
          releaseGate2 = r;
        });

        const clock2 = createFakeClock();
        const queue2 = createInMemoryFlowQueue();
        const history2 = createInMemoryFlowRunRepository({ clock: clock2 });
        const realRedisEngine = createFlowEngineSystem({
          clock: clock2,
          queue: queue2,
          history: history2,
          extraNodes: [
            {
              description: { name: "test.lua_hold", version: 1, displayName: "Lua Hold" },
              paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
              async execute() {
                markEntered2();
                await gate2;
                return { kind: "output", outputs: [[{ json: { text: "lua-ok" } }]] };
              },
            },
          ],
        });

        const realRedisWorker = await realRedisEngine.consumeJobs({ sweepIntervalMs: 0, runInitialSweep: false });
        try {
          // 1. Live key present -> atomic Lua EVAL updates hash and refreshes TTL to 3600
          const presentRun = await realRedisEngine.addJob({
            userId: "u-lua",
            flow: {
              schemaVersion: 1,
              nodes: [{ id: "n_lua", type: "test.lua_hold", typeVersion: 1, params: {} }],
              connections: {},
            },
          });
          const liveKey = `flow:run:${presentRun.runId}`;
          ttls.set(liveKey, 120); // Simulate TTL decayed to 120s while queued

          const drainPresent = queue2.drain();
          await entered2;

          assert.equal(nonAtomicExistsCalls, 0, "updateLiveStatus must NOT call non-atomic EXISTS");
          assert.equal(nonAtomicHsetCalls, 0, "updateLiveStatus must NOT call non-atomic HSET");
          assert.ok(evalCalls.length >= 2, "Expected atomic Lua EVAL calls for running + onNodeStart");
          assert.equal(ttls.get(liveKey), 3600, "Atomic Lua EVAL must refresh TTL to 3600s");
          assert.equal(hashes.get(liveKey)?.status, "running");
          assert.equal(hashes.get(liveKey)?.currentNode, "n_lua");

          releaseGate2();
          await drainPresent;

          // 2. Expired/swept key missing before worker starts -> atomic Lua EVAL is a strict no-op (zero resurrection)
          const expiredRun = await realRedisEngine.addJob({
            userId: "u-lua",
            flow: makeTextFlow("expired-key-no-resurrect"),
          });
          const expiredKey = `flow:run:${expiredRun.runId}`;
          hashes.delete(expiredKey);
          ttls.delete(expiredKey);

          await queue2.drain();
          assert.equal(hashes.has(expiredKey), false, "Expired key must never be resurrected as a TTL-less zombie");
          assert.equal(ttls.has(expiredKey), false);
          assert.equal(nonAtomicExistsCalls, 0);
          assert.equal(nonAtomicHsetCalls, 0);
        } finally {
          await realRedisWorker.stop();
        }
      } finally {
        redisConnection.multi = origMulti;
        redisConnection.hset = origHset;
        redisConnection.expire = origExpire;
        redisConnection.exists = origExists;
        redisConnection.hgetall = origHgetall;
        redisConnection.del = origDel;
        redisConnection.eval = origEval;
        redisConnection.get = origGet;
        redisConnection.set = origSet;
      }
    });
  });

  describe("Slice 6 — Single-flush DB persistence & cooperative cancelRun (ADR-0024)", () => {
    it("flushes all nodeSummaries in ONE atomic finalizeRun DB write for both completed and failed runs", async () => {
      const { engine, queue, history } = createTestFlowEngine();
      const worker = await engine.consumeJobs({ sweepIntervalMs: 0, runInitialSweep: false });

      try {
        const chainFlow = {
          schemaVersion: 1,
          nodes: [
            { id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } },
            { id: "n2", type: "core.text", typeVersion: 1, params: { text: "{{ $json.text }}-b" } },
            { id: "n3", type: "core.text", typeVersion: 1, params: { text: "{{ $json.text }}-c" } },
            {
              id: "n4",
              type: "core.if",
              typeVersion: 1,
              params: { conditions: [{ leftValue: "{{ $json.text }}", operator: "equals", rightValue: "a-b-c" }] },
            },
            { id: "n_true", type: "core.text", typeVersion: 1, params: { text: "done" } },
            { id: "n_false", type: "core.text", typeVersion: 1, params: { text: "never" } },
          ],
          connections: {
            n1: { main: [[{ node: "n2", type: "main", index: 0 }]] },
            n2: { main: [[{ node: "n3", type: "main", index: 0 }]] },
            n3: { main: [[{ node: "n4", type: "main", index: 0 }]] },
            n4: {
              main: [
                [{ node: "n_true", type: "main", index: 0 }],
                [{ node: "n_false", type: "main", index: 0 }],
              ],
            },
          },
        };

        history.resetOpCounts();
        const okAccepted = await engine.addJob({ userId: "u-flush", flow: chainFlow });
        await queue.drain();

        const okOps = history.getOpCounts();
        assert.equal(okOps.insertRun, 1);
        assert.equal(okOps.markRunning, 1);
        assert.equal(okOps.finalizeRun, 1, "Single atomic finalizeRun write flushes all nodeSummaries");

        const okRun = await engine.getRun({ userId: "u-flush", runId: okAccepted.runId });
        assert.equal(okRun.status, "completed");
        assert.equal(okRun.nodeSummaries.n1.status, "completed");
        assert.equal(okRun.nodeSummaries.n_true.status, "completed");
        assert.equal(okRun.nodeSummaries.n_false.status, "skipped");

        // Also verify failed run with remaining skipped nodes performs 0 per-node DB writes
        history.resetOpCounts();
        const failAccepted = await engine.addJob({
          userId: "u-flush",
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n1", type: "core.text", typeVersion: 1, params: { text: "{{ $trigger.missingRequired }}" } },
              { id: "n2", type: "core.text", typeVersion: 1, params: { text: "after" } },
              { id: "n3", type: "core.text", typeVersion: 1, params: { text: "after2" } },
            ],
            connections: {
              n1: { main: [[{ node: "n2", type: "main", index: 0 }]] },
              n2: { main: [[{ node: "n3", type: "main", index: 0 }]] },
            },
          },
        });
        await queue.drain();

        const failOps = history.getOpCounts();
        assert.equal(failOps.finalizeRun, 1, "Single atomic finalizeRun write on failed/skipped nodes");
        const failRun = await engine.getRun({ userId: "u-flush", runId: failAccepted.runId });
        assert.equal(failRun.status, "failed");
        assert.equal(failRun.nodeSummaries.n1.status, "failed");
        assert.equal(failRun.nodeSummaries.n2.status, "skipped");
        assert.equal(failRun.nodeSummaries.n3.status, "skipped");
      } finally {
        await worker.stop();
      }
    });

    it("supports cancelRun for pending queued jobs, in-flight running jobs, terminal idempotency, and cross-user isolation", async () => {
      let releaseBlocked;
      let markBlockedEntered;
      let signalWasAborted = false;
      const blockedEntered = new Promise((r) => {
        markBlockedEntered = r;
      });
      const executedNodes = [];

      const { engine, queue } = createTestFlowEngine({
        extraNodes: [
          {
            description: {
              name: "test.cancellable_wait",
              version: 1,
              layer: "base",
              displayName: "Cancellable Wait",
              category: "core",
              summary: "Waits until aborted or released.",
              capabilities: [],
              inputs: [],
              outputs: [{ key: "main", type: "main", displayName: "Out" }],
              properties: [],
            },
            paramsSchema: { safeParse: (v) => ({ success: true, data: v || {} }) },
            async execute(ctx) {
              executedNodes.push(ctx.nodeId);
              markBlockedEntered();
              return new Promise((resolve, reject) => {
                if (ctx.signal?.aborted) {
                  signalWasAborted = true;
                  reject(ctx.signal.reason);
                  return;
                }
                const onAbort = () => {
                  signalWasAborted = true;
                  reject(ctx.signal.reason);
                };
                ctx.signal?.addEventListener("abort", onAbort, { once: true });
                releaseBlocked = () => {
                  ctx.signal?.removeEventListener("abort", onAbort);
                  resolve({ kind: "output", outputs: [[{ json: { done: true } }]] });
                };
              });
            },
          },
        ],
      });

      const worker = await engine.consumeJobs({ sweepIntervalMs: 0, runInitialSweep: false });
      try {
        // 1. Cancel a PENDING queued job before worker drains it -> zero nodes execute
        const pendingJob = await engine.addJob({
          userId: "u-cancel",
          flow: makeTextFlow("should-never-run", "n_pending"),
        });

        // Cross-user cancel MUST fail closed with FlowNotFoundError
        await assert.rejects(
          () => engine.cancelRun({ userId: "u-attacker", runId: pendingJob.runId }),
          (err) => err instanceof FlowNotFoundError
        );

        const cancelPendingRes = await engine.cancelRun({ userId: "u-cancel", runId: pendingJob.runId });
        assert.deepEqual(cancelPendingRes, {
          runId: pendingJob.runId,
          status: "pending",
          cancelled: true,
          alreadyTerminal: false,
        });

        await queue.drain();
        const pendingView = await engine.getRun({ userId: "u-cancel", runId: pendingJob.runId });
        assert.equal(pendingView.status, "failed");
        assert.equal(pendingView.errorSummary.code, "FLOW_STOP_REQUESTED");
        assert.equal(pendingView.errorSummary.nodeId, null);
        assert.equal(pendingView.nodeSummaries.n_pending.status, "skipped");

        // Re-cancelling a terminal run is idempotent
        const repeatCancel = await engine.cancelRun({ userId: "u-cancel", runId: pendingJob.runId });
        assert.deepEqual(repeatCancel, {
          runId: pendingJob.runId,
          status: "failed",
          cancelled: false,
          alreadyTerminal: true,
        });

        // 2. Cancel an IN-FLIGHT RUNNING job -> instant AbortSignal abort & skips downstream node
        const runningJob = await engine.addJob({
          userId: "u-cancel",
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_wait", type: "test.cancellable_wait", typeVersion: 1, params: {} },
              { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "after" } },
            ],
            connections: {
              n_wait: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
            },
          },
        });

        const drainPromise = queue.drain();
        await blockedEntered;

        const cancelRunningRes = await engine.cancelRun({ userId: "u-cancel", runId: runningJob.runId });
        assert.equal(cancelRunningRes.cancelled, true);
        assert.equal(cancelRunningRes.status, "running");

        await drainPromise;
        assert.equal(signalWasAborted, true, "In-process cancelRun must abort node AbortSignal immediately");
        assert.deepEqual(executedNodes, ["n_wait"]);

        const cancelledRun = await engine.getRun({ userId: "u-cancel", runId: runningJob.runId });
        assert.equal(cancelledRun.status, "failed");
        assert.equal(cancelledRun.errorSummary.code, "FLOW_STOP_REQUESTED");
        assert.equal(cancelledRun.nodeSummaries.n_wait.status, "failed");
        assert.equal(cancelledRun.nodeSummaries.n_after.status, "skipped");
        if (releaseBlocked) releaseBlocked();
      } finally {
        await worker.stop();
      }
    });

    it("propagates cross-process cancelRun via MGET poll across long node, retryOnFail backoff, and core.loop", async () => {
      const clock = createFakeClock();
      const queue = createInMemoryFlowQueue();
      const activeRuns = createInMemoryActiveRunsStore({ clock });
      const history = createInMemoryFlowRunRepository({ clock });

      let markNodeEntered;
      let nodeEntered;
      let lastSignalAborted = false;
      let retryAttempts = 0;
      let loopIterations = 0;
      let markRetrySleeping;
      let retrySleeping;

      const waitNode = {
        description: {
          name: "test.xproc_wait",
          version: 1,
          layer: "base",
          displayName: "Cross-Process Wait",
          category: "core",
          summary: "Waits for external abort.",
          capabilities: [],
          inputs: [{ key: "main", type: "main", displayName: "In", required: false }],
          outputs: [{ key: "main", type: "main", displayName: "Out" }],
          properties: [],
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v || {} }) },
        async execute(ctx) {
          if (ctx.params?.trackLoop) loopIterations += 1;
          markNodeEntered();
          return new Promise((_, reject) => {
            const onAbort = () => {
              lastSignalAborted = true;
              reject(ctx.signal.reason);
            };
            if (ctx.signal?.aborted) {
              onAbort();
              return;
            }
            ctx.signal?.addEventListener("abort", onAbort, { once: true });
          });
        },
      };

      const retryFailNode = {
        description: {
          name: "test.xproc_retry_fail",
          version: 1,
          layer: "base",
          displayName: "Retry Fail",
          category: "core",
          summary: "Fails transiently to enter retryOnFail backoff.",
          capabilities: [],
          inputs: [],
          outputs: [{ key: "main", type: "main", displayName: "Out" }],
          properties: [],
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v || {} }) },
        async execute() {
          retryAttempts += 1;
          markRetrySleeping();
          throw Object.assign(new Error("Transient upstream 503"), { statusCode: 503 });
        },
      };

      // Simulate Process 0 (API) and Process 1 (Worker) as completely separate system instances
      const apiEngine = createFlowEngineSystem({
        queue,
        activeRuns,
        history,
        clock,
        extraNodes: [waitNode, retryFailNode],
      });
      const workerEngine = createFlowEngineSystem({
        queue,
        activeRuns,
        history,
        clock,
        extraNodes: [waitNode, retryFailNode],
      });

      const worker = await workerEngine.consumeJobs({
        sweepIntervalMs: 0,
        runInitialSweep: false,
        cancelPollIntervalMs: 25,
      });

      try {
        // 1. Mid-long-node cross-process cancel + 24h cancel key TTL check
        lastSignalAborted = false;
        nodeEntered = new Promise((r) => {
          markNodeEntered = r;
        });
        const longJob = await apiEngine.addJob({
          userId: "u-xproc",
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "n_wait", type: "test.xproc_wait", typeVersion: 1, params: {} },
              { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "never" } },
            ],
            connections: { n_wait: { main: [[{ node: "n_after", type: "main", index: 0 }]] } },
          },
        });
        const longDrain = queue.drain();
        await nodeEntered;

        const cancelStartedMs = performance.now();
        await apiEngine.cancelRun({ userId: "u-xproc", runId: longJob.runId });
        assert.ok(activeRuns.getCancelTtlMs(longJob.runId) >= 86_000_000, "Cancel key TTL must be 24h (86400s)");

        await longDrain;
        assert.ok(performance.now() - cancelStartedMs < 500, "Cross-process cancel must abort promptly via MGET poll");
        assert.equal(lastSignalAborted, true);
        const longView = await apiEngine.getRun({ userId: "u-xproc", runId: longJob.runId });
        assert.equal(longView.status, "failed");
        assert.equal(longView.errorSummary.code, "FLOW_STOP_REQUESTED");
        assert.equal(longView.nodeSummaries.n_wait.status, "failed");
        assert.equal(longView.nodeSummaries.n_after.status, "skipped");

        // 2. Mid-retryOnFail backoff cross-process cancel (aborts 4s sleep immediately, 0 extra retries)
        retryAttempts = 0;
        retrySleeping = new Promise((r) => {
          markRetrySleeping = r;
        });
        const retryJob = await apiEngine.addJob({
          userId: "u-xproc",
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_retry",
                type: "test.xproc_retry_fail",
                typeVersion: 1,
                retryOnFail: true,
                maxTries: 3,
                waitBetweenTries: 4_000,
                params: {},
              },
            ],
            connections: {},
          },
        });
        const retryDrain = queue.drain();
        await retrySleeping;
        const retryCancelStart = performance.now();
        await apiEngine.cancelRun({ userId: "u-xproc", runId: retryJob.runId });
        await retryDrain;

        assert.ok(performance.now() - retryCancelStart < 1_000, "Retry backoff sleep must abort immediately");
        assert.equal(retryAttempts, 1, "Must not execute retry attempt 2 after cross-process cancel");
        const retryView = await apiEngine.getRun({ userId: "u-xproc", runId: retryJob.runId });
        assert.equal(retryView.status, "failed");
        assert.equal(retryView.errorSummary.code, "FLOW_STOP_REQUESTED");

        // 3. Mid-core.loop cross-process cancel (aborts iteration 1 immediately, never reaches iteration 2)
        loopIterations = 0;
        lastSignalAborted = false;
        nodeEntered = new Promise((r) => {
          markNodeEntered = r;
        });
        const loopJob = await apiEngine.addJob({
          userId: "u-xproc",
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_loop",
                type: "core.loop",
                typeVersion: 1,
                params: {
                  source: "parameter",
                  mode: "count",
                  count: 5,
                  workflowJson: {
                    schemaVersion: 1,
                    nodes: [{ id: "body_wait", type: "test.xproc_wait", typeVersion: 1, params: { trackLoop: true } }],
                    connections: {},
                  },
                },
              },
            ],
            connections: {},
          },
        });
        const loopDrain = queue.drain();
        await nodeEntered;
        const loopCancelStart = performance.now();
        await apiEngine.cancelRun({ userId: "u-xproc", runId: loopJob.runId });
        await loopDrain;

        assert.ok(performance.now() - loopCancelStart < 500, "core.loop must abort promptly via MGET poll");
        assert.equal(loopIterations, 1);
        assert.equal(lastSignalAborted, true);
        const loopView = await apiEngine.getRun({ userId: "u-xproc", runId: loopJob.runId });
        assert.equal(loopView.status, "failed");
        assert.equal(loopView.errorSummary.code, "FLOW_STOP_REQUESTED");
      } finally {
        await worker.stop();
      }
    });

    it("finalizes pending cancel cleanly with all nodes skipped both when removePendingJob succeeds and when worker wins the lock race", async () => {
      const executedNodes = [];
      const spyNode = {
        description: {
          name: "test.spy_skip",
          version: 1,
          layer: "base",
          displayName: "Spy",
          category: "core",
          summary: "Tracks executions.",
          capabilities: [],
          inputs: [{ key: "main", type: "main", displayName: "In", required: false }],
          outputs: [{ key: "main", type: "main", displayName: "Out" }],
          properties: [],
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v || {} }) },
        async execute(ctx) {
          executedNodes.push(ctx.nodeId);
          return { kind: "output", outputs: [[{ json: { ok: true } }]] };
        },
      };

      const twoNodeFlow = {
        schemaVersion: 1,
        nodes: [
          { id: "n1", type: "test.spy_skip", typeVersion: 1, params: {} },
          { id: "n2", type: "test.spy_skip", typeVersion: 1, params: {} },
        ],
        connections: { n1: { main: [[{ node: "n2", type: "main", index: 0 }]] } },
      };

      // Case A: removePendingJob succeeds -> finalized immediately without needing worker drain
      const { engine, queue, activeRuns, history } = createTestFlowEngine({ extraNodes: [spyNode] });
      const jobA = await engine.addJob({ userId: "u-pend", flow: twoNodeFlow });
      assert.equal(queue.pendingCount(), 1);

      const cancelA = await engine.cancelRun({ userId: "u-pend", runId: jobA.runId });
      assert.deepEqual(cancelA, {
        runId: jobA.runId,
        status: "pending",
        cancelled: true,
        alreadyTerminal: false,
      });
      assert.equal(queue.pendingCount(), 0, "removePendingJob must evict queued pending job");
      assert.equal(activeRuns.hasLiveStatus(jobA.runId), false, "Live status must be deleted after DB persist");

      const viewA = await engine.getStatus({ userId: "u-pend", runId: jobA.runId });
      assert.equal(viewA.status, "failed");
      assert.equal(viewA.isTerminal, true);
      assert.equal(viewA.errorSummary.code, "FLOW_STOP_REQUESTED");
      assert.equal(viewA.errorSummary.nodeId, null);
      assert.equal(viewA.nodeSummaries.n1.status, "skipped");
      assert.equal(viewA.nodeSummaries.n2.status, "skipped");
      assert.equal(executedNodes.length, 0);

      // Case B: removePendingJob returns false (simulating worker already locked job) -> worker catches cancel pre-markRunning
      queue.setDisableRemovePending(true);
      const worker = await engine.consumeJobs({ sweepIntervalMs: 0, runInitialSweep: false });
      try {
        const jobB = await engine.addJob({ userId: "u-pend", flow: twoNodeFlow });
        const cancelB = await engine.cancelRun({ userId: "u-pend", runId: jobB.runId });
        assert.equal(cancelB.cancelled, true);
        assert.equal(queue.pendingCount(), 1);

        history.resetOpCounts();
        await queue.drain();

        assert.equal(executedNodes.length, 0, "Worker must catch pre-start cancel before executing any node");
        assert.equal(history.getOpCounts().markRunning, 0, "Pre-start cancelled job must never call markRunning");
        const viewB = await engine.getRun({ userId: "u-pend", runId: jobB.runId });
        assert.equal(viewB.status, "failed");
        assert.equal(viewB.errorSummary.code, "FLOW_STOP_REQUESTED");
        assert.equal(viewB.errorSummary.nodeId, null);
        assert.equal(viewB.nodeSummaries.n1.status, "skipped");
        assert.equal(viewB.nodeSummaries.n2.status, "skipped");
        assert.equal(viewB.startedAt, null);
      } finally {
        await worker.stop();
      }
    });

    it("uniformly trims userId and runId across addJob, idempotency, getStatus, cancelRun, getRun, and listRuns", async () => {
      const { engine, queue, activeRuns, history } = createTestFlowEngine();

      const first = await engine.addJob({
        userId: "  u-trim  ",
        flow: makeTextFlow("trimmed"),
        idempotencyKey: "idem-trim-key",
      });
      assert.equal(first.queued, true);
      assert.equal(activeRuns.getLiveRaw(first.runId).userId, "u-trim");
      assert.equal(history.getRawRow(first.runId).user_id, "u-trim");

      // Replay with already-trimmed userId must deduplicate against the same Redis/DB key
      const dup = await engine.addJob({
        userId: "u-trim",
        flow: makeTextFlow("trimmed"),
        idempotencyKey: "idem-trim-key",
      });
      assert.equal(dup.deduplicated, true);
      assert.equal(dup.runId, first.runId);

      // getStatus, cancelRun, getRun, listRuns all accept untrimmed userId / runId seamlessly
      const statusPending = await engine.getStatus({ userId: " u-trim ", runId: `  ${first.runId}  ` });
      assert.equal(statusPending.status, "pending");
      assert.equal(statusPending.userId, "u-trim");

      const cancelRes = await engine.cancelRun({ userId: "  u-trim ", runId: ` ${first.runId} ` });
      assert.equal(cancelRes.cancelled, true);
      assert.equal(cancelRes.runId, first.runId);

      const histRun = await engine.getRun({ userId: " u-trim ", runId: ` ${first.runId} ` });
      assert.equal(histRun.status, "failed");
      assert.equal(histRun.errorSummary.code, "FLOW_STOP_REQUESTED");

      const listed = await engine.listRuns({ userId: "  u-trim  " });
      assert.equal(listed.items.length, 1);
      assert.equal(listed.items[0].runId, first.runId);
      assert.equal(queue.pendingCount(), 0);
    });

    it("delivers live.signal and abort lifecycle to custom consumeJobs(handler) callbacks and stop({ abortActive: true })", async () => {
      const { engine, queue } = createTestFlowEngine();

      let entered;
      let markEntered;
      let observedReasonCode = null;
      const worker = await engine.consumeJobs(
        async (job, live) => {
          assert.ok(live.signal instanceof AbortSignal, "live.signal must be exposed to custom handlers");
          assert.equal(typeof live.checkCancel, "function");
          await live.markRunning();
          markEntered();
          await new Promise((resolve) => {
            if (live.signal.aborted) {
              observedReasonCode = live.signal.reason?.code ?? null;
              resolve();
              return;
            }
            live.signal.addEventListener(
              "abort",
              () => {
                observedReasonCode = live.signal.reason?.code ?? null;
                resolve();
              },
              { once: true }
            );
          });
          await live.complete({
            status: "failed",
            historyPersisted: false,
            errorSummary: {
              code: observedReasonCode || "FLOW_STOP_REQUESTED",
              kind: "permanent",
              message: "Flow run stop requested",
              nodeId: null,
            },
          });
        },
        { sweepIntervalMs: 0, runInitialSweep: false, cancelPollIntervalMs: 0 }
      );

      try {
        // 1. Custom handler receives live.signal abort on cancelRun
        entered = new Promise((r) => {
          markEntered = r;
        });
        const job1 = await engine.addJob({ userId: "u-custom", flow: makeTextFlow("a") });
        const drain1 = queue.drain();
        await entered;
        await engine.cancelRun({ userId: "u-custom", runId: job1.runId });
        await drain1;
        assert.equal(observedReasonCode, "FLOW_STOP_REQUESTED");

        // 2. worker.stop({ abortActive: true }) aborts active custom handler cleanly
        observedReasonCode = null;
        entered = new Promise((r) => {
          markEntered = r;
        });
        await engine.addJob({ userId: "u-custom", flow: makeTextFlow("b") });
        const drain2 = queue.drain();
        await entered;
        await worker.stop({ abortActive: true });
        await drain2;
        assert.equal(observedReasonCode, "FLOW_STOP_REQUESTED");
      } finally {
        await worker.stop();
      }
    });

    it("keeps cancel poller alive during worker.stop() drain and recovers from transient getCancelledRunIds failures", async () => {
      const clock = createFakeClock();
      const baseQueue = createInMemoryFlowQueue();
      const activeRuns = createInMemoryActiveRunsStore({ clock });
      const history = createInMemoryFlowRunRepository({ clock });

      // Simulate BullMQ worker.close() waiting for in-flight jobs to drain during stopConsumer().
      let inFlightDrain = null;
      const drainingQueue = {
        ...baseQueue,
        async stopConsumer() {
          if (inFlightDrain) {
            await inFlightDrain;
          }
          await baseQueue.stopConsumer();
        },
      };

      // Fail the first getCancelledRunIds call transiently, then succeed on subsequent ticks.
      let pollAttempts = 0;
      const origGetCancelled = activeRuns.getCancelledRunIds.bind(activeRuns);
      const flakyActiveRuns = {
        ...activeRuns,
        async getCancelledRunIds(ids) {
          pollAttempts += 1;
          if (pollAttempts === 1) {
            throw new Error("Transient Redis MGET hiccup");
          }
          return origGetCancelled(ids);
        },
      };

      let markEntered;
      const entered = new Promise((r) => {
        markEntered = r;
      });
      const waitNode = {
        description: {
          name: "test.drain_wait",
          version: 1,
          layer: "base",
          displayName: "Drain Wait",
          category: "core",
          summary: "Waits for abort.",
          capabilities: [],
          inputs: [],
          outputs: [{ key: "main", type: "main", displayName: "Out" }],
          properties: [],
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v || {} }) },
        async execute(ctx) {
          markEntered();
          return new Promise((_, reject) => {
            const onAbort = () => reject(ctx.signal.reason);
            if (ctx.signal?.aborted) {
              onAbort();
              return;
            }
            ctx.signal?.addEventListener("abort", onAbort, { once: true });
          });
        },
      };

      const apiEngine = createFlowEngineSystem({
        queue: drainingQueue,
        activeRuns: flakyActiveRuns,
        history,
        clock,
        extraNodes: [waitNode],
      });
      const workerEngine = createFlowEngineSystem({
        queue: drainingQueue,
        activeRuns: flakyActiveRuns,
        history,
        clock,
        extraNodes: [waitNode],
      });

      const worker = await workerEngine.consumeJobs({
        sweepIntervalMs: 0,
        runInitialSweep: false,
        cancelPollIntervalMs: 20,
      });

      const job = await apiEngine.addJob({
        userId: "u-drain",
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_wait", type: "test.drain_wait", typeVersion: 1, params: {} }],
          connections: {},
        },
      });

      inFlightDrain = baseQueue.drain();
      await entered;

      // Begin graceful worker.stop() drain FIRST, then issue cross-process cancel mid-drain.
      const stopPromise = worker.stop();
      await apiEngine.cancelRun({ userId: "u-drain", runId: job.runId });
      await stopPromise;

      assert.ok(pollAttempts >= 2, "Poller must survive transient MGET error and abort on next tick during drain");
      const view = await apiEngine.getRun({ userId: "u-drain", runId: job.runId });
      assert.equal(view.status, "failed");
      assert.equal(view.errorSummary.code, "FLOW_STOP_REQUESTED");
    });

    it("returns alreadyTerminal without writing a bogus failed Redis fallback when removePendingJob races with a completed DB row", async () => {
      const { engine, activeRuns, history, clock } = createTestFlowEngine();
      const job = await engine.addJob({
        userId: "u-race",
        flow: makeTextFlow("raced", "n_race"),
      });

      // Simulate concurrent completion in Postgres while live Redis still says pending and job remained in queue.
      await history.finalizeRun({
        runId: job.runId,
        status: "completed",
        finalOutput: { n_race: { text: "raced" } },
        nodeSummaries: {
          n_race: { status: "completed", cost: 0, error: null, startedAt: null, finishedAt: null },
        },
        totalCostCredits: 0,
        errorSummary: null,
        finishedAt: new Date(clock.now()).toISOString(),
      });

      const cancelRes = await engine.cancelRun({ userId: "u-race", runId: job.runId });
      assert.deepEqual(cancelRes, {
        runId: job.runId,
        status: "completed",
        cancelled: false,
        alreadyTerminal: true,
      });
      assert.equal(activeRuns.hasLiveStatus(job.runId), false, "Must NOT write a fake failed Redis fallback");
      assert.equal(await activeRuns.isCancelRequested(job.runId), false);
    });

    it("trims flowId in runFlow, rejects blank userId in validateFlow, and classifies plain external ac.abort() as FLOW_RUN_TIMEOUT", async () => {
      const syncRejectOnAbortNode = {
        description: {
          name: "test.sync_abort_throw",
          version: 1,
          layer: "base",
          displayName: "Sync Abort Throw",
          category: "core",
          summary: "Throws a plain Error synchronously on signal abort.",
          capabilities: [],
          inputs: [],
          outputs: [{ key: "main", type: "main", displayName: "Out" }],
          properties: [],
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v || {} }) },
        async execute(ctx) {
          return new Promise((_, reject) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                reject(new Error("raw node abort error"));
              },
              { once: true }
            );
          });
        },
      };

      const { engine, history } = createTestFlowEngine({ extraNodes: [syncRejectOnAbortNode] });

      // 1. validateFlow rejects blank/non-string userId consistently with runFlow
      for (const badUserId of ["", "   ", 123]) {
        await assert.rejects(
          () => engine.validateFlow({ flow: makeTextFlow("ok"), userId: badUserId }),
          (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_USER_ID"
        );
      }

      // 2. runFlow trims flowId in both returned view and persisted DB row
      const trimmedRun = await engine.runFlow({
        userId: "u-trim-flow",
        flowId: "  flow-id-42  ",
        flow: makeTextFlow("hello"),
        recordHistory: true,
      });
      assert.equal(trimmedRun.status, "completed");
      assert.equal(trimmedRun.flowId, "flow-id-42");
      assert.equal(history.getRawRow(trimmedRun.runId).flow_id, "flow-id-42");

      // 3. Plain external ac.abort() (non-FlowEngineError DOMException) classifies as FLOW_RUN_TIMEOUT
      const ac = new AbortController();
      const abortRunPromise = engine.runFlow({
        userId: "u-abort",
        signal: ac.signal,
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_sync", type: "test.sync_abort_throw", typeVersion: 1, params: {} }],
          connections: {},
        },
      });
      setTimeout(() => ac.abort(), 15);
      const abortRes = await abortRunPromise;
      assert.equal(abortRes.status, "failed");
      assert.equal(abortRes.errorSummary.code, "FLOW_RUN_TIMEOUT");
      assert.equal(abortRes.errorSummary.nodeId, "n_sync");
    });

    it("reconciles completed live pending runs, preserves newer idempotency locks on zombie sweep, and bounds DAG final_output sanitization", async () => {
      const { engine, clock, activeRuns, history } = createTestFlowEngine();
      const worker = await engine.consumeJobs({ runInitialSweep: false });
      try {
        // 1. Pending row past 60m with completed Redis live fallback reconciles to completed & keeps idempotency key
        const t0 = new Date(clock.now()).toISOString();
        await history.insertRun({ id: "run-pend-done", userId: "u-b4", status: "pending", clientIdempotencyKey: "k-done", createdAt: t0 });
        await activeRuns.setLiveStatus("run-pend-done", { runId: "run-pend-done", userId: "u-b4", status: "completed", finishedAt: t0 }, 7200);

        // 2. Old zombie pending row must NOT delete a newer run's live Redis idempotency lock
        await history.insertRun({ id: "run-old-zombie", userId: "u-b4", status: "pending", clientIdempotencyKey: "k-shared", createdAt: t0 });
        await activeRuns.setIdempotency("u-b4", "k-shared", "run-newer-active", 86_400);

        clock.advanceBy(61 * 60 * 1000);
        const swept = await worker.sweepNow();
        assert.equal(swept.runIds.includes("run-pend-done"), false);
        assert.equal(history.getRawRow("run-pend-done").status, "completed");
        assert.equal(history.getRawRow("run-pend-done").client_idempotency_key, "k-done");
        assert.equal(swept.runIds.includes("run-old-zombie"), true);
        assert.equal(await activeRuns.getIdempotency("u-b4", "k-shared"), "run-newer-active");
      } finally {
        await worker.stop();
      }

      // 3. 20-level shared-reference DAG in final_output short-circuits fast to _truncated: true
      const emitDagNode = {
        description: { name: "test.emit_dag", version: 1, displayName: "Emit DAG" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          let dag = { v: 1 };
          for (let i = 0; i < 20; i += 1) dag = { a: dag, b: dag, c: dag };
          return { outputs: [[{ json: dag }]] };
        },
      };
      const hDag = createTestFlowEngine({ extraNodes: [emitDagNode] });
      const startMs = Date.now();
      const dagRun = await hDag.engine.runFlow({
        userId: "u-b4-dag",
        recordHistory: true,
        flow: { schemaVersion: 1, nodes: [{ id: "d", type: "test.emit_dag", typeVersion: 1, params: {} }], connections: {} },
      });
      assert.equal(dagRun.status, "completed");
      assert.ok(Date.now() - startMs < 2_000, "DAG final_output sanitization must short-circuit quickly");
      assert.deepEqual(hDag.history.getRawRow(dagRun.runId).final_output, {
        _truncated: true,
        maxBytes: 65_536,
        originalBytes: 65_537,
      });
    });

    it("serializes Date (ISO / null for invalid Date) and BigInt cleanly in terminal final_output persistence", async () => {
      const emitDateBigIntNode = {
        description: { name: "test.emit_date_bigint", version: 1, displayName: "Emit Date BigInt" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          return {
            outputs: [[
              {
                json: {
                  validDate: new Date("2027-01-01T00:00:00.000Z"),
                  invalidDate: new Date("not-a-date"),
                  bigId: 9007199254740993n,
                  nested: [new Date("2027-06-15T12:30:00.000Z"), 42n],
                },
              },
            ]],
          };
        },
      };

      const { engine, history } = createTestFlowEngine({ extraNodes: [emitDateBigIntNode] });
      const res = await engine.runFlow({
        userId: "u-date-bigint",
        recordHistory: true,
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_db", type: "test.emit_date_bigint", typeVersion: 1, params: {} }],
          connections: {},
        },
      });
      assert.equal(res.status, "completed");
      assert.equal(res.historyPersisted, true);
      assert.deepEqual(history.getRawRow(res.runId).final_output, {
        n_db: {
          validDate: "2027-01-01T00:00:00.000Z",
          invalidDate: null,
          bigId: "9007199254740993",
          nested: ["2027-06-15T12:30:00.000Z", "42"],
        },
      });
    });
  });
});
