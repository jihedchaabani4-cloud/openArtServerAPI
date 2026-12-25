/**
 * Public-seam V1 Runtime, Sweeper, Timeout & Multi-Tenant Isolation Gate (#54).
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `#models/tools`, `#shared`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs.readFile*`, zero `process.exit`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as flowEngineTools from "#flow-engine/tools";
import {
  createFlowEngineSystem,
  listNodeTypes,
  validateFlow,
  runFlowDirect,
  startRun,
  getStatus,
  getRun,
  listRuns,
  deleteOldRuns,
  startFlowWorker,
  stopFlowWorker,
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
import { runModel } from "#models/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

const EXPECTED_ADR_0021_EXPORTS = [
  "FlowEngineError",
  "FlowExecutionError",
  "FlowForbiddenNodeError",
  "FlowInfrastructureError",
  "FlowNotFoundError",
  "FlowTimeoutError",
  "FlowValidationError",
  "backendTools",
  "createFlowEngineSystem",
  "deleteOldRuns",
  "directTools",
  "getRun",
  "getStatus",
  "historyTools",
  "isFlowEngineError",
  "isTransientFlowError",
  "listNodeTypes",
  "listRuns",
  "runFlowDirect",
  "startFlowWorker",
  "startRun",
  "stopFlowWorker",
  "validateFlow",
  "workerTools",
].sort();

describe("System 7: Flow Engine — Production Runtime, Sweeper, Timeouts & Concurrent Isolation (#54)", () => {
  describe("Slice 1 — Worker concurrency env default (Rule R3) & option validation", () => {
    it("defaults startFlowWorker concurrency to envConfig.flowWorkerConcurrency (clamped 3..6) and rejects invalid explicit options", async () => {
      const origConcurrency = process.env.FLOW_WORKER_CONCURRENCY;
      try {
        // Default env fallback -> 4
        delete process.env.FLOW_WORKER_CONCURRENCY;
        const hDefault = createTestFlowEngine();
        const wDefault = await hDefault.engine.startFlowWorker({ sweepIntervalMs: 0, runInitialSweep: false });
        assert.equal(wDefault.concurrency, 4);
        assert.equal(hDefault.queue.getLastConcurrency(), 4);
        await hDefault.engine.stopFlowWorker();

        // Explicit env value within 3..6 -> honored
        process.env.FLOW_WORKER_CONCURRENCY = "6";
        const hSix = createTestFlowEngine();
        const wSix = await hSix.engine.startFlowWorker({ sweepIntervalMs: 0, runInitialSweep: false });
        assert.equal(wSix.concurrency, 6);
        assert.equal(hSix.queue.getLastConcurrency(), 6);
        await hSix.engine.stopFlowWorker();

        // Out-of-range env value -> clamped into 3..6
        process.env.FLOW_WORKER_CONCURRENCY = "99";
        const hClampedHigh = createTestFlowEngine();
        const wClampedHigh = await hClampedHigh.engine.startFlowWorker({ sweepIntervalMs: 0, runInitialSweep: false });
        assert.equal(wClampedHigh.concurrency, 6);
        await hClampedHigh.engine.stopFlowWorker();

        process.env.FLOW_WORKER_CONCURRENCY = "1";
        const hClampedLow = createTestFlowEngine();
        const wClampedLow = await hClampedLow.engine.startFlowWorker({ sweepIntervalMs: 0, runInitialSweep: false });
        assert.equal(wClampedLow.concurrency, 3);
        await hClampedLow.engine.stopFlowWorker();

        // Explicit invalid concurrency still fails with permanent FlowValidationError
        const hVal = createTestFlowEngine();
        for (const badConcurrency of [0, 2, 7, 4.2, "4", null, NaN, Infinity]) {
          await assert.rejects(
            () => hVal.engine.startFlowWorker({ concurrency: badConcurrency, sweepIntervalMs: 0, runInitialSweep: false }),
            (err) => err instanceof FlowValidationError && err.kind === "permanent" && !isTransientFlowError(err)
          );
        }

        // Invalid sweepIntervalMs fails with permanent FlowValidationError
        for (const badInterval of [-1, -100, 1.5, "60000", null, NaN, Infinity]) {
          await assert.rejects(
            () => hVal.engine.startFlowWorker({ sweepIntervalMs: badInterval, runInitialSweep: false }),
            (err) => err instanceof FlowValidationError && err.kind === "permanent" && !isTransientFlowError(err)
          );
        }
      } finally {
        if (origConcurrency === undefined) {
          delete process.env.FLOW_WORKER_CONCURRENCY;
        } else {
          process.env.FLOW_WORKER_CONCURRENCY = origConcurrency;
        }
      }
    });
  });

  describe("Slice 2 — StuckRunSweeperService, crash-drop 31m sweep & worker timer teardown", () => {
    it("never replays a crash-dropped run and marks runs stuck > 30 min as failed (FLOW_RUN_STUCK_TIMEOUT, transient) via workerHandle.sweepNow()", async () => {
      let llmExecutions = 0;
      const { engine, clock, queue, activeRuns, history } = createTestFlowEngine({
        models: {
          async runModel() {
            llmExecutions += 1;
            return { content: "should-not-replay" };
          },
        },
      });

      const handle = await engine.startFlowWorker({ concurrency: 4, sweepIntervalMs: 0, runInitialSweep: false });
      try {
        // 1. Enqueue a run and simulate a crash-drop (maxStalledCount: 0 -> never replayed)
        const dropped = await engine.startRun({
          userId: "user-crash",
          flow: {
            schemaVersion: 1,
            settings: { timeoutSeconds: 1800 },
            nodes: [{ id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "hello" } }],
            connections: {},
          },
        });
        queue.dropNextJob();
        await queue.drain();
        await queue.drain();
        assert.equal(llmExecutions, 0, "Crash-dropped job must never be replayed");
        assert.equal(queue.pendingCount(), 0);

        // Simulate worker having entered running state right before process SIGKILL at t = T0
        const t0Iso = new Date(clock.now()).toISOString();
        await history.markRunning({ runId: dropped.runId, userId: "user-crash", startedAt: t0Iso });
        await activeRuns.setLiveStatus(
          dropped.runId,
          {
            runId: dropped.runId,
            userId: "user-crash",
            flowId: null,
            status: "running",
            currentNode: "n_llm",
            startedAt: t0Iso,
            finishedAt: null,
            createdAt: t0Iso,
            errorSummary: null,
          },
          3600
        );

        // Also create an untouched pending run at t = T0 (must NEVER be swept as stuck-running)
        const pendingRun = await engine.startRun({
          userId: "user-crash",
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "waiting-in-queue" } }],
            connections: {},
          },
        });

        // Advance 20 min and seed a younger running run (age will be 11 min when dropped is 31 min)
        clock.advanceBy(20 * 60 * 1000);
        const recentRunId = randomUUID();
        history.seedRow({
          id: recentRunId,
          user_id: "user-crash",
          status: "running",
          started_at: new Date(clock.now()).toISOString(),
          created_at: new Date(clock.now()).toISOString(),
        });

        // At T0 + 29 min: dropped run is still < 30 min -> sweepNow sweeps 0 runs
        clock.advanceBy(9 * 60 * 1000);
        const beforeThreshold = await handle.sweepNow();
        assert.deepEqual(beforeThreshold, { sweptCount: 0, runIds: [] });
        assert.equal((await engine.getStatus({ userId: "user-crash", runId: dropped.runId })).status, "running");

        // Advance +2 min (T0 + 31 min): dropped run > 30 min -> swept!
        clock.advanceBy(2 * 60 * 1000);
        const swept = await handle.sweepNow();
        assert.equal(swept.sweptCount, 1);
        assert.deepEqual(swept.runIds, [dropped.runId]);

        // Stale Redis live key was cleared so getStatus immediately reflects durable failed state
        assert.equal(activeRuns.hasLiveStatus(dropped.runId), false);
        const statusView = await engine.getStatus({ userId: "user-crash", runId: dropped.runId });
        assert.equal(statusView.status, "failed");
        assert.equal(statusView.isTerminal, true);
        assert.equal(statusView.errorSummary.code, "FLOW_RUN_STUCK_TIMEOUT");
        assert.equal(statusView.errorSummary.kind, "transient");
        assert.ok(statusView.finishedAt);

        const historyView = await engine.getRun({ userId: "user-crash", runId: dropped.runId });
        assert.equal(historyView.status, "failed");
        assert.equal(historyView.errorSummary.code, "FLOW_RUN_STUCK_TIMEOUT");
        assert.equal(historyView.errorSummary.kind, "transient");

        // Younger running run (11 min old) and pending run remain untouched
        assert.equal((await engine.getRun({ userId: "user-crash", runId: recentRunId })).status, "running");
        assert.equal((await engine.getRun({ userId: "user-crash", runId: pendingRun.runId })).status, "pending");

        // Repeating sweepNow is idempotent (0 more swept)
        assert.deepEqual(await handle.sweepNow(), { sweptCount: 0, runIds: [] });
        assert.equal(llmExecutions, 0, "Swept run must never be replayed");
      } finally {
        await handle.stop();
      }
    });

    it("runs non-fatal initial boot sweep by default and respects runInitialSweep: false", async () => {
      // 1. Default runInitialSweep: true sweeps pre-existing stuck runs on worker start
      const hBoot = createTestFlowEngine();
      const staleId = randomUUID();
      hBoot.history.seedRow({
        id: staleId,
        user_id: "u-boot",
        status: "running",
        started_at: new Date(hBoot.clock.now() - 35 * 60 * 1000).toISOString(),
        created_at: new Date(hBoot.clock.now() - 35 * 60 * 1000).toISOString(),
      });

      const bootWorker = await hBoot.engine.startFlowWorker({ sweepIntervalMs: 0 });
      try {
        const view = await hBoot.engine.getRun({ userId: "u-boot", runId: staleId });
        assert.equal(view.status, "failed");
        assert.equal(view.errorSummary.code, "FLOW_RUN_STUCK_TIMEOUT");
        assert.equal(view.errorSummary.kind, "transient");
      } finally {
        await bootWorker.stop();
      }

      // 2. Failing boot sweep is non-fatal: worker still starts and executes jobs normally
      const hNonFatal = createTestFlowEngine();
      hNonFatal.history.setFailOnOperation("markStuckRunningAsFailed", new Error("Simulated transient DB outage on boot"));
      const worker = await hNonFatal.engine.startFlowWorker({ sweepIntervalMs: 0, runInitialSweep: true });
      try {
        assert.equal(worker.isRunning, true);
        const accepted = await hNonFatal.engine.startRun({
          userId: "u-boot-ok",
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "survived-boot-sweep-error" } }],
            connections: {},
          },
        });
        await hNonFatal.queue.drain();
        const done = await hNonFatal.engine.getStatus({ userId: "u-boot-ok", runId: accepted.runId });
        assert.equal(done.status, "completed");
        assert.deepEqual(done.finalOutput, { n1: { text: "survived-boot-sweep-error" } });
      } finally {
        await worker.stop();
      }

      // 3. runInitialSweep: false skips boot sweep until explicit sweepNow()
      const hSkip = createTestFlowEngine();
      const skippedId = randomUUID();
      hSkip.history.seedRow({
        id: skippedId,
        user_id: "u-skip",
        status: "running",
        started_at: new Date(hSkip.clock.now() - 40 * 60 * 1000).toISOString(),
        created_at: new Date(hSkip.clock.now() - 40 * 60 * 1000).toISOString(),
      });
      const skipWorker = await hSkip.engine.startFlowWorker({ sweepIntervalMs: 0, runInitialSweep: false });
      try {
        assert.equal((await hSkip.engine.getRun({ userId: "u-skip", runId: skippedId })).status, "running");
        const swept = await skipWorker.sweepNow();
        assert.deepEqual(swept, { sweptCount: 1, runIds: [skippedId] });
      } finally {
        await skipWorker.stop();
      }
    });

    it("schedules a non-overlapping periodic sweeper interval, respects DISABLE_IN_PROCESS_REAPER, and awaits in-flight sweeps on stopFlowWorker", async () => {
      const origReaper = process.env.DISABLE_IN_PROCESS_REAPER;
      try {
        delete process.env.DISABLE_IN_PROCESS_REAPER;

        // 1. Periodic interval sweeps stuck runs automatically and tears down cleanly
        const hPeriodic = createTestFlowEngine();
        const periodicId = randomUUID();
        hPeriodic.history.seedRow({
          id: periodicId,
          user_id: "u-periodic",
          status: "running",
          started_at: new Date(hPeriodic.clock.now() - 35 * 60 * 1000).toISOString(),
          created_at: new Date(hPeriodic.clock.now() - 35 * 60 * 1000).toISOString(),
        });

        const periodicWorker = await hPeriodic.engine.startFlowWorker({
          sweepIntervalMs: 15,
          runInitialSweep: false,
        });
        try {
          await new Promise((r) => setTimeout(r, 70));
          const view = await hPeriodic.engine.getRun({ userId: "u-periodic", runId: periodicId });
          assert.equal(view.status, "failed");
          assert.equal(view.errorSummary.code, "FLOW_RUN_STUCK_TIMEOUT");
        } finally {
          await hPeriodic.engine.stopFlowWorker();
        }
        assert.equal(periodicWorker.isRunning, false);

        // 2. Non-overlapping guard & stopFlowWorker awaiting an in-flight sweep
        let inFlight = 0;
        let maxConcurrentSweeps = 0;
        let sweepEntered;
        let releaseSweep;
        const sweepStarted = new Promise((r) => {
          sweepEntered = r;
        });
        const sweepGate = new Promise((r) => {
          releaseSweep = r;
        });
        let sweepFinished = false;

        const baseRepo = createTestFlowEngine().history;
        const slowHistory = {
          ...baseRepo,
          async markStuckRunningAsFailed(args) {
            inFlight += 1;
            if (inFlight > maxConcurrentSweeps) maxConcurrentSweeps = inFlight;
            sweepEntered();
            await sweepGate;
            try {
              return await baseRepo.markStuckRunningAsFailed(args);
            } finally {
              inFlight -= 1;
              sweepFinished = true;
            }
          },
        };

        const hOverlap = createTestFlowEngine({ history: slowHistory });
        const overlapWorker = await hOverlap.engine.startFlowWorker({
          sweepIntervalMs: 10,
          runInitialSweep: false,
        });

        await sweepStarted;
        // Let multiple interval ticks fire while the first sweep is still blocked
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(maxConcurrentSweeps, 1, "Sweeper ticks must never overlap");

        let stopResolved = false;
        const stopPromise = hOverlap.engine.stopFlowWorker().then(() => {
          stopResolved = true;
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(stopResolved, false, "stopFlowWorker must await in-flight sweep before resolving");

        releaseSweep();
        await stopPromise;
        assert.equal(sweepFinished, true);
        assert.equal(stopResolved, true);
        assert.equal(overlapWorker.isRunning, false);

        // 3. DISABLE_IN_PROCESS_REAPER=true suppresses periodic interval while sweepNow() still works
        process.env.DISABLE_IN_PROCESS_REAPER = "true";
        const hDisabled = createTestFlowEngine();
        const disabledId = randomUUID();
        hDisabled.history.seedRow({
          id: disabledId,
          user_id: "u-reaper-off",
          status: "running",
          started_at: new Date(hDisabled.clock.now() - 45 * 60 * 1000).toISOString(),
          created_at: new Date(hDisabled.clock.now() - 45 * 60 * 1000).toISOString(),
        });

        const disabledWorker = await hDisabled.engine.startFlowWorker({
          sweepIntervalMs: 10,
          runInitialSweep: false,
        });
        try {
          await new Promise((r) => setTimeout(r, 45));
          assert.equal(
            (await hDisabled.engine.getRun({ userId: "u-reaper-off", runId: disabledId })).status,
            "running",
            "Interval sweep must not run when DISABLE_IN_PROCESS_REAPER=true"
          );
          const manual = await disabledWorker.sweepNow();
          assert.deepEqual(manual, { sweptCount: 1, runIds: [disabledId] });
        } finally {
          await hDisabled.engine.stopFlowWorker();
        }
      } finally {
        if (origReaper === undefined) {
          delete process.env.DISABLE_IN_PROCESS_REAPER;
        } else {
          process.env.DISABLE_IN_PROCESS_REAPER = origReaper;
        }
      }
    });

    it("deduplicates concurrent startFlowWorker() calls and cancels/tears down cleanly when stopFlowWorker() is called mid-start", async () => {
      const origReaper = process.env.DISABLE_IN_PROCESS_REAPER;
      try {
        delete process.env.DISABLE_IN_PROCESS_REAPER;

        // 1. Concurrent Promise.all([startFlowWorker(), startFlowWorker()]) must only start 1 consumer and 1 sweep timer
        let startConsumerCalls = 0;
        let stopConsumerCalls = 0;
        let sweepCalls = 0;
        const base1 = createTestFlowEngine();
        const slowQueue1 = {
          ...base1.queue,
          async startConsumer(proc, opts) {
            startConsumerCalls += 1;
            await new Promise((r) => setTimeout(r, 20));
            return base1.queue.startConsumer(proc, opts);
          },
          async stopConsumer() {
            stopConsumerCalls += 1;
            return base1.queue.stopConsumer();
          },
        };
        const slowHistory1 = {
          ...base1.history,
          async markStuckRunningAsFailed(args) {
            sweepCalls += 1;
            await new Promise((r) => setTimeout(r, 15));
            return base1.history.markStuckRunningAsFailed(args);
          },
        };

        const hConc = createTestFlowEngine({ queue: slowQueue1, history: slowHistory1 });
        const [w1, w2] = await Promise.all([
          hConc.engine.startFlowWorker({ concurrency: 4, sweepIntervalMs: 25, runInitialSweep: true }),
          hConc.engine.startFlowWorker({ concurrency: 5, sweepIntervalMs: 25, runInitialSweep: true }),
        ]);

        assert.strictEqual(w1, w2, "Concurrent startFlowWorker() calls must return the same active handle");
        assert.equal(startConsumerCalls, 1, "Must invoke queue.startConsumer exactly once");
        assert.equal(w1.concurrency, 4);
        assert.equal(w1.isRunning, true);

        await hConc.engine.stopFlowWorker();
        const sweepCountAfterStop = sweepCalls;
        await new Promise((r) => setTimeout(r, 70));
        assert.equal(
          sweepCalls,
          sweepCountAfterStop,
          "Zero leaked setInterval timers may fire after stopFlowWorker()"
        );
        assert.equal(stopConsumerCalls, 1);

        // 2. stopFlowWorker() called mid-start while boot sweep is awaiting
        let bootEntered;
        let releaseBoot;
        const bootStarted = new Promise((r) => {
          bootEntered = r;
        });
        const bootGate = new Promise((r) => {
          releaseBoot = r;
        });
        let midStartConsumerCalls = 0;
        let midSweepCount = 0;

        const base2 = createTestFlowEngine();
        const queue2 = {
          ...base2.queue,
          async startConsumer(proc, opts) {
            midStartConsumerCalls += 1;
            return base2.queue.startConsumer(proc, opts);
          },
        };
        const history2 = {
          ...base2.history,
          async markStuckRunningAsFailed(args) {
            midSweepCount += 1;
            if (midSweepCount === 1) {
              bootEntered();
              await bootGate;
            }
            return base2.history.markStuckRunningAsFailed(args);
          },
        };

        const hMidBoot = createTestFlowEngine({ queue: queue2, history: history2 });
        const startPromise2 = hMidBoot.engine.startFlowWorker({
          concurrency: 4,
          sweepIntervalMs: 15,
          runInitialSweep: true,
        });
        await bootStarted;

        let stopDone2 = false;
        const stopPromise2 = hMidBoot.engine.stopFlowWorker().then(() => {
          stopDone2 = true;
        });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(stopDone2, false, "stopFlowWorker() must await in-flight startFlowWorker()");

        releaseBoot();
        const [handle2] = await Promise.all([startPromise2, stopPromise2]);
        assert.equal(stopDone2, true);
        assert.equal(handle2.isRunning, false, "Cancelled startup must not leave worker running");
        assert.equal(midStartConsumerCalls, 0, "Consumer must not start when stop was requested during boot sweep");
        assert.equal(base2.queue.isConsumerRunning(), false);

        const sweepsAfterMidBootStop = midSweepCount;
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(midSweepCount, sweepsAfterMidBootStop, "No sweep timer may leak after mid-boot stop");

        // 3. stopFlowWorker() called mid-start while queue.startConsumer is awaiting
        let consumerEntered;
        let releaseConsumer;
        const consumerStarted = new Promise((r) => {
          consumerEntered = r;
        });
        const consumerGate = new Promise((r) => {
          releaseConsumer = r;
        });
        let consumerStops3 = 0;
        let sweeps3 = 0;

        const base3 = createTestFlowEngine();
        const queue3 = {
          ...base3.queue,
          async startConsumer(proc, opts) {
            consumerEntered();
            await consumerGate;
            return base3.queue.startConsumer(proc, opts);
          },
          async stopConsumer() {
            consumerStops3 += 1;
            return base3.queue.stopConsumer();
          },
        };
        const history3 = {
          ...base3.history,
          async markStuckRunningAsFailed(args) {
            sweeps3 += 1;
            return base3.history.markStuckRunningAsFailed(args);
          },
        };

        const hMidConsumer = createTestFlowEngine({ queue: queue3, history: history3 });
        const startPromise3 = hMidConsumer.engine.startFlowWorker({
          concurrency: 4,
          sweepIntervalMs: 15,
          runInitialSweep: false,
        });
        await consumerStarted;

        let stopDone3 = false;
        const stopPromise3 = hMidConsumer.engine.stopFlowWorker().then(() => {
          stopDone3 = true;
        });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(stopDone3, false, "stopFlowWorker() must await in-flight queue.startConsumer()");

        releaseConsumer();
        const [handle3] = await Promise.all([startPromise3, stopPromise3]);
        assert.equal(stopDone3, true);
        assert.equal(handle3.isRunning, false);
        assert.equal(base3.queue.isConsumerRunning(), false, "Consumer started right before stop must be closed");
        assert.ok(consumerStops3 >= 1);

        await new Promise((r) => setTimeout(r, 50));
        assert.equal(sweeps3, 0, "No sweep timer may start or fire after mid-consumer stop");
      } finally {
        if (origReaper === undefined) {
          delete process.env.DISABLE_IN_PROCESS_REAPER;
        } else {
          process.env.DISABLE_IN_PROCESS_REAPER = origReaper;
        }
      }
    });
  });

  describe("Slice 3 — Run-level wall-clock timeout enforcement (settings.timeoutSeconds <= 1800s)", () => {
    it("aborts in-flight ai.llm and non-LLM nodes with transient FLOW_RUN_TIMEOUT when settings.timeoutSeconds expires", async () => {
      let llmSignal = null;
      let slowNodeSignal = null;
      let downstreamRan = 0;

      const models = {
        runModel({ abortSignal }) {
          llmSignal = abortSignal;
          // Promptly reject with AbortError when run-level AbortSignal fires (realistic fetch/SDK behavior)
          return new Promise((_, reject) => {
            abortSignal.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted by run timeout", "AbortError")),
              { once: true }
            );
          });
        },
      };

      const slowCustomNode = {
        description: { name: "test.slow", version: 1, visibility: "public", displayName: "Slow Node" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        execute(ctx) {
          slowNodeSignal = ctx.signal;
          return new Promise((_, reject) => {
            ctx.signal.addEventListener(
              "abort",
              () => reject(new DOMException("Slow node aborted", "AbortError")),
              { once: true }
            );
          });
        },
      };

      const downstreamProbe = {
        description: { name: "test.after", version: 1, visibility: "public", displayName: "After" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          downstreamRan += 1;
          return { kind: "output", outputs: [[{ json: { ok: true } }]] };
        },
      };

      const { engine, queue, clock } = createTestFlowEngine({
        models,
        extraNodes: [
          slowCustomNode,
          downstreamProbe,
          {
            description: { name: "test.step_clock", version: 1, visibility: "public", displayName: "Step Clock" },
            paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
            async execute() {
              clock.advanceBy(920);
              return { kind: "output", outputs: [[{ json: { ok: true } }]] };
            },
          },
        ],
      });

      const worker = await engine.startFlowWorker({ sweepIntervalMs: 0, runInitialSweep: false });
      try {
        // 1. ai.llm (defaultTimeoutMs 60s) inside a 1s run budget -> must fail with FLOW_RUN_TIMEOUT (not FLOW_NODE_TIMEOUT / FLOW_EXECUTION_ERROR)
        const llmRun = await engine.startRun({
          userId: "u-run-timeout",
          flow: {
            schemaVersion: 1,
            settings: { timeoutSeconds: 1 },
            nodes: [
              { id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "slow llm" } },
              { id: "n_after", type: "test.after", typeVersion: 1, params: {} },
            ],
            connections: {
              n_llm: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
            },
          },
        });
        await queue.drain();

        assert.ok(llmSignal instanceof AbortSignal);
        assert.equal(llmSignal.aborted, true, "Linked run-level AbortSignal must abort runModel");
        assert.equal(downstreamRan, 0);

        const llmView = await engine.getStatus({ userId: "u-run-timeout", runId: llmRun.runId });
        assert.equal(llmView.status, "failed");
        assert.equal(llmView.isTerminal, true);
        assert.equal(llmView.errorSummary.code, "FLOW_RUN_TIMEOUT");
        assert.equal(llmView.errorSummary.kind, "transient");
        assert.equal(llmView.errorSummary.nodeId, "n_llm");
        assert.equal(llmView.nodeSummaries.n_llm.status, "failed");
        assert.equal(llmView.nodeSummaries.n_after.status, "skipped");

        // 2. Non-LLM node (no per-node default timeout) inside a 1s run budget -> also aborts with FLOW_RUN_TIMEOUT
        const slowRun = await engine.startRun({
          userId: "u-run-timeout",
          flow: {
            schemaVersion: 1,
            settings: { timeoutSeconds: 1 },
            nodes: [
              { id: "n_slow", type: "test.slow", typeVersion: 1, params: {} },
              { id: "n_after", type: "test.after", typeVersion: 1, params: {} },
            ],
            connections: {
              n_slow: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
            },
          },
        });
        await queue.drain();

        assert.ok(slowNodeSignal instanceof AbortSignal);
        assert.equal(slowNodeSignal.aborted, true);
        assert.equal(downstreamRan, 0);

        const slowView = await engine.getStatus({ userId: "u-run-timeout", runId: slowRun.runId });
        assert.equal(slowView.status, "failed");
        assert.equal(slowView.errorSummary.code, "FLOW_RUN_TIMEOUT");
        assert.equal(slowView.errorSummary.kind, "transient");
        assert.equal(slowView.errorSummary.nodeId, "n_slow");
        assert.equal(slowView.nodeSummaries.n_after.status, "skipped");

        // 3. Multi-node run where prior node consumed 920ms of a 1s budget -> remaining 80ms expires as FLOW_RUN_TIMEOUT (not FLOW_NODE_TIMEOUT)
        const budgetRun = await engine.startRun({
          userId: "u-run-timeout",
          flow: {
            schemaVersion: 1,
            settings: { timeoutSeconds: 1 },
            nodes: [
              { id: "n_step", type: "test.step_clock", typeVersion: 1, params: {} },
              { id: "n_llm_budget", type: "ai.llm", typeVersion: 1, params: { prompt: "exceeds remaining run budget" } },
              { id: "n_after", type: "test.after", typeVersion: 1, params: {} },
            ],
            connections: {
              n_step: { main: [[{ node: "n_llm_budget", type: "main", index: 0 }]] },
              n_llm_budget: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
            },
          },
        });
        await queue.drain();

        const budgetView = await engine.getStatus({ userId: "u-run-timeout", runId: budgetRun.runId });
        assert.equal(budgetView.status, "failed");
        assert.equal(budgetView.errorSummary.code, "FLOW_RUN_TIMEOUT");
        assert.equal(budgetView.errorSummary.kind, "transient");
        assert.equal(budgetView.errorSummary.nodeId, "n_llm_budget");
        assert.equal(budgetView.nodeSummaries.n_step.status, "completed");
        assert.equal(budgetView.nodeSummaries.n_llm_budget.status, "failed");
        assert.equal(budgetView.nodeSummaries.n_after.status, "skipped");
      } finally {
        await worker.stop();
      }
    });
  });

  describe("Slice 4 — Lazy production defaults, sealed ADR-0021 surface & cold-boot zero-I/O subprocess", () => {
    it("attaches lazy Redis/BullMQ/Supabase defaults when ports are omitted while explicit null ports fail closed", async () => {
      const prodDefaults = createFlowEngineSystem({ models: { runModel } });
      assert.equal(Object.isFrozen(prodDefaults), true);
      assert.deepEqual(Object.keys(prodDefaults).sort(), [
        "backend",
        "deleteOldRuns",
        "direct",
        "getRun",
        "getStatus",
        "history",
        "listNodeTypes",
        "listRuns",
        "runFlowDirect",
        "startFlowWorker",
        "startRun",
        "stopFlowWorker",
        "validateFlow",
        "worker",
      ]);

      // Passing invalid flow reaches schema validation (past _requirePortsForStart), proving lazy queue/activeRuns/history defaults are bound without opening sockets
      await assert.rejects(
        () => prodDefaults.startRun({ userId: "u-lazy", flow: { schemaVersion: 99, nodes: [], connections: {} } }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_SCHEMA_INVALID"
      );

      // Passing invalid concurrency reaches concurrency validation (past port checks) without starting BullMQ
      await assert.rejects(
        () => prodDefaults.startFlowWorker({ concurrency: 2 }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_CONCURRENCY"
      );

      // Idempotent stopFlowWorker on an unstarted default engine does zero network I/O
      await prodDefaults.stopFlowWorker();

      // Explicit null ports MUST still fail closed with permanent FlowInfrastructureError
      const noQueue = createTestFlowEngine({ queue: null });
      await assert.rejects(
        () => noQueue.engine.startRun({ userId: "u-null", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }], connections: {} } }),
        (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_QUEUE_PORT_UNAVAILABLE" && err.kind === "permanent"
      );
      await assert.rejects(
        () => noQueue.engine.startFlowWorker(),
        (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_QUEUE_PORT_UNAVAILABLE" && err.kind === "permanent"
      );

      const noActiveRuns = createTestFlowEngine({ activeRuns: null });
      await assert.rejects(
        () => noActiveRuns.engine.startRun({ userId: "u-null", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }], connections: {} } }),
        (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_ACTIVE_RUNS_PORT_UNAVAILABLE" && err.kind === "permanent"
      );
      await assert.rejects(
        () => noActiveRuns.engine.getStatus({ userId: "u-null", runId: randomUUID() }),
        (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_ACTIVE_RUNS_PORT_UNAVAILABLE" && err.kind === "permanent"
      );

      const noHistory = createTestFlowEngine({ history: null });
      await assert.rejects(
        () => noHistory.engine.startRun({ userId: "u-null", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "a" } }], connections: {} } }),
        (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_HISTORY_PORT_UNAVAILABLE" && err.kind === "permanent"
      );
    });

    it("seals exact 24 ADR-0021 exports, fails closed on unbound default delegators, and cold-boots cleanly in NODE_ENV=production with empty REDIS_URL", async () => {
      assert.deepEqual(Object.keys(flowEngineTools).sort(), EXPECTED_ADR_0021_EXPORTS);
      assert.equal(Object.keys(flowEngineTools).length, 24);

      for (const ErrorCtor of [
        FlowValidationError,
        FlowForbiddenNodeError,
        FlowNotFoundError,
        FlowExecutionError,
        FlowTimeoutError,
        FlowInfrastructureError,
      ]) {
        assert.ok(new ErrorCtor("sample") instanceof FlowEngineError);
      }

      for (const leaked of [
        "ActiveRunsStore",
        "RedisActiveRunsAdapter",
        "BullMQFlowQueueAdapter",
        "StuckRunSweeperService",
        "SupabaseFlowRunRepository",
        "FlowExecutor",
        "NodeRegistry",
        "FlowManagerService",
        "RunHistoryService",
        "flowWorker",
        "router",
        "default",
      ]) {
        assert.equal(flowEngineTools[leaked], undefined, `Must not leak internal symbol "${leaked}"`);
      }

      // All 10 unbound default delegators fail closed with permanent FLOW_ENGINE_NOT_CONFIGURED
      for (const call of [
        () => listNodeTypes(),
        () => validateFlow({ flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "hi" } }], connections: {} } }),
        () => runFlowDirect({ userId: "u-1", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "hi" } }], connections: {} } }),
        () => startRun({ userId: "u-1", flow: { schemaVersion: 1, nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: "hi" } }], connections: {} } }),
        () => getStatus({ userId: "u-1", runId: randomUUID() }),
        () => getRun({ userId: "u-1", runId: randomUUID() }),
        () => listRuns({ userId: "u-1" }),
        () => deleteOldRuns({ olderThan: "2026-01-01T00:00:00.000Z" }),
        () => startFlowWorker(),
        () => stopFlowWorker(),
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

      // Cold-boot NODE_ENV=production subprocess with empty REDIS_URL/SUPABASE_URL and lazy production defaults
      const script = `
        import * as tools from "#flow-engine/tools";
        import { runModel } from "#models/tools";

        const handle = tools.createFlowEngineSystem({ models: { runModel }, bindDefault: true });
        let schemaCode = null;
        try {
          await tools.startRun({ userId: "u-prod", flow: { schemaVersion: 99, nodes: [], connections: {} } });
        } catch (err) {
          schemaCode = err.code;
        }
        let concurrencyCode = null;
        try {
          await tools.startFlowWorker({ concurrency: 99 });
        } catch (err) {
          concurrencyCode = err.code;
        }
        await tools.stopFlowWorker();
        console.log("RESULT:" + JSON.stringify({
          exportCount: Object.keys(tools).length,
          frozen: Object.isFrozen(handle),
          schemaCode,
          concurrencyCode,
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
          SUPABASE_URL: "",
          SUPABASE_KEY: "",
          SUPABASE_SERVICE_ROLE_KEY: "",
        },
        encoding: "utf8",
        timeout: 8000,
      });

      assert.equal(res.status, 0, `Cold boot subprocess failed (status=${res.status}): ${res.stderr}`);
      const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"));
      assert.ok(line, `Missing RESULT line in stdout: ${res.stdout}`);
      assert.deepEqual(JSON.parse(line.slice("RESULT:".length)), {
        exportCount: 24,
        frozen: true,
        schemaCode: "FLOW_SCHEMA_INVALID",
        concurrencyCode: "FLOW_INVALID_CONCURRENCY",
      });
    });
  });

  describe("Slice 5 — Concurrent 'Cat vs. Car' multi-tenant & same-user isolation + raw Run History zero-prompt audit", () => {
    it("runs concurrent core.text -> ai.llm flows across distinct and identical userIds with zero per-user throttling, zero cross-leakage, and zero persisted prompts/inputs/intermediates", async () => {
      let inFlight = 0;
      let peakInFlight = 0;
      const inFlightByUser = new Map();
      const peakByUser = new Map();

      let releaseBarrier;
      let markAllEntered;
      const allFourEntered = new Promise((r) => {
        markAllEntered = r;
      });
      const barrier = new Promise((r) => {
        releaseBarrier = r;
      });

      const delayBySubject = {
        Truck: 5,
        Cat: 15,
        Car: 25,
        Kitten: 35,
      };

      const models = {
        async runModel({ modelId, userId, prompt, systemPrompt }) {
          assert.equal(modelId, "gemini-3.1-flash-lite");
          inFlight += 1;
          if (inFlight > peakInFlight) peakInFlight = inFlight;
          const userCount = (inFlightByUser.get(userId) || 0) + 1;
          inFlightByUser.set(userId, userCount);
          if (userCount > (peakByUser.get(userId) || 0)) {
            peakByUser.set(userId, userCount);
          }

          if (inFlight === 4) {
            markAllEntered();
          }

          await barrier;

          // Parse tag from resolved prompt and sleep in interleaved order to maximize overlap
          const match = /SUBJECT=([A-Za-z]+)\|TONE=([A-Za-z]+)/.exec(prompt);
          const subject = match?.[1] || "UNKNOWN";
          const tone = match?.[2] || "UNKNOWN";
          assert.ok(systemPrompt.includes("SYSTEM_SENTINEL_"), "systemPrompt must be forwarded");

          await new Promise((r) => setTimeout(r, delayBySubject[subject] ?? 10));

          inFlight -= 1;
          inFlightByUser.set(userId, (inFlightByUser.get(userId) || 1) - 1);

          return {
            content: `FINAL_ANSWER::${userId}::${subject}::${tone}`,
            raw: `FINAL_ANSWER::${userId}::${subject}::${tone}`,
            model: "gemini-3.1-flash-lite",
            durationMs: delayBySubject[subject] ?? 10,
          };
        },
      };

      const { engine, queue, activeRuns, history } = createTestFlowEngine({ models });
      const worker = await engine.startFlowWorker({ concurrency: 4, sweepIntervalMs: 0, runInitialSweep: false });

      const buildFlow = () => ({
        schemaVersion: 1,
        settings: { timeoutSeconds: 60 },
        nodes: [
          {
            id: "n_prep",
            type: "core.text",
            typeVersion: 1,
            params: {
              text: "INTERMEDIATE_BRIEF_{{ $trigger.triggerMarker }}|SUBJECT={{ $trigger.subject }}|TONE={{ $trigger.tone }}",
            },
          },
          {
            id: "n_llm",
            type: "ai.llm",
            typeVersion: 1,
            params: {
              systemPrompt: "SYSTEM_SENTINEL_{{ $trigger.triggerMarker }}",
              prompt: 'PROMPT_SENTINEL_PREFIX {{ $node["n_prep"].json.text }}',
            },
          },
        ],
        connections: {
          n_prep: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
        },
      });

      const specs = [
        { key: "cat-1", userId: "tenant-cat", subject: "Cat", tone: "playful", triggerMarker: "CAT_INPUT_ALPHA_111" },
        { key: "cat-2", userId: "tenant-cat", subject: "Kitten", tone: "sleepy", triggerMarker: "CAT_INPUT_BETA_222" },
        { key: "car-1", userId: "tenant-car", subject: "Car", tone: "sporty", triggerMarker: "CAR_INPUT_GAMMA_333" },
        { key: "car-2", userId: "tenant-car", subject: "Truck", tone: "rugged", triggerMarker: "CAR_INPUT_DELTA_444" },
      ];

      try {
        // Start all 4 runs simultaneously via Promise.all
        const accepted = await Promise.all(
          specs.map((spec) =>
            engine.startRun({
              userId: spec.userId,
              flow: buildFlow(),
              input: {
                subject: spec.subject,
                tone: spec.tone,
                triggerMarker: spec.triggerMarker,
              },
            })
          )
        );

        const drainPromise = queue.drain();
        await allFourEntered;

        // Mid-flight proof: all 4 runs (2 for tenant-cat, 2 for tenant-car) are executing concurrently
        assert.equal(peakInFlight, 4, "All 4 runs must execute concurrently at worker concurrency 4");
        assert.equal(peakByUser.get("tenant-cat"), 2, "Zero per-user throttling for tenant-cat");
        assert.equal(peakByUser.get("tenant-car"), 2, "Zero per-user throttling for tenant-car");

        // Mid-flight live status isolation & cross-tenant refusal
        const midStatuses = await Promise.all(
          specs.map((spec, idx) => engine.getStatus({ userId: spec.userId, runId: accepted[idx].runId }))
        );
        for (const view of midStatuses) {
          assert.equal(view.status, "running");
          assert.equal(view.isTerminal, false);
          assert.equal(view.currentNode, "n_llm");
        }
        await assert.rejects(
          () => engine.getStatus({ userId: "tenant-cat", runId: accepted[2].runId }),
          FlowNotFoundError
        );
        await assert.rejects(
          () => engine.getStatus({ userId: "tenant-car", runId: accepted[0].runId }),
          FlowNotFoundError
        );

        // Release barrier and wait for interleaved completion
        releaseBarrier();
        await drainPromise;

        // Verify strict per-run output, nodeSummaries, Redis cleanup, and cross-tenant isolation
        for (let i = 0; i < specs.length; i += 1) {
          const spec = specs[i];
          const runId = accepted[i].runId;
          const expectedText = `FINAL_ANSWER::${spec.userId}::${spec.subject}::${spec.tone}`;

          assert.equal(activeRuns.hasLiveStatus(runId), false, "Redis live status must be deleted after persisted finishRun");

          const statusView = await engine.getStatus({ userId: spec.userId, runId });
          const runView = await engine.getRun({ userId: spec.userId, runId });
          assert.deepEqual(statusView, runView);

          assert.equal(runView.status, "completed");
          assert.equal(runView.isTerminal, true);
          assert.equal(runView.errorSummary, null);
          assert.equal(runView.totalCostCredits, 0);
          assert.deepEqual(runView.finalOutput, { n_llm: { text: expectedText } });
          assert.equal(runView.nodeSummaries.n_prep.status, "completed");
          assert.equal(runView.nodeSummaries.n_llm.status, "completed");

          // Audit raw persisted Run History row: ZERO prompts, systemPrompt, $trigger, or intermediate payloads
          const rawRow = history.getRawRow(runId);
          assert.ok(rawRow, `Expected raw persisted Run History row for ${spec.key}`);
          assert.deepEqual(Object.keys(rawRow.final_output), ["n_llm"], "Only terminal node output may persist");
          assert.deepEqual(Object.keys(rawRow.node_summaries).sort(), ["n_llm", "n_prep"]);
          for (const summary of Object.values(rawRow.node_summaries)) {
            assert.deepEqual(Object.keys(summary).sort(), ["cost", "error", "finishedAt", "startedAt", "status"]);
          }

          const rawJson = JSON.stringify(rawRow);
          for (const forbidden of [
            "CAT_INPUT_ALPHA_111",
            "CAT_INPUT_BETA_222",
            "CAR_INPUT_GAMMA_333",
            "CAR_INPUT_DELTA_444",
            "SYSTEM_SENTINEL_",
            "PROMPT_SENTINEL_PREFIX",
            "INTERMEDIATE_BRIEF_",
            "$trigger",
            "systemPrompt",
          ]) {
            assert.equal(rawJson.includes(forbidden), false, `Persisted row for ${spec.key} leaked "${forbidden}"`);
          }
        }

        // Tenant-scoped listRuns & cross-tenant getRun refusal
        const catList = await engine.listRuns({ userId: "tenant-cat" });
        const carList = await engine.listRuns({ userId: "tenant-car" });
        assert.deepEqual(
          new Set(catList.items.map((r) => r.runId)),
          new Set([accepted[0].runId, accepted[1].runId])
        );
        assert.deepEqual(
          new Set(carList.items.map((r) => r.runId)),
          new Set([accepted[2].runId, accepted[3].runId])
        );

        await assert.rejects(
          () => engine.getRun({ userId: "tenant-cat", runId: accepted[3].runId }),
          (err) => err instanceof FlowNotFoundError && err.statusCode === 404
        );
        await assert.rejects(
          () => engine.getRun({ userId: "tenant-car", runId: accepted[1].runId }),
          (err) => err instanceof FlowNotFoundError && err.statusCode === 404
        );
      } finally {
        await worker.stop();
      }
    });
  });
});
