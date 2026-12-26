/**
 * Flow Worker lifecycle controller connecting FlowQueuePort -> per-run FlowExecutor.
 * Enforces explicit concurrency in 3..6, idempotent start/stop, and race-free
 * terminal transition (finishRun DB write before deleting Redis live status).
 */
import { createLogger, envConfig, runWithContext, wrapWorkerJob } from "#shared";
import { validateFlow as compileAndValidateFlow } from "../schema/flowValidator.js";
import { FlowExecutor } from "../core/FlowExecutor.js";
import { FlowInfrastructureError, FlowValidationError } from "../errors.js";
import { sanitizeErrorSummary } from "../services/RunHistoryService.js";
import { StuckRunSweeperService } from "../services/StuckRunSweeperService.js";

const logger = createLogger("flow-engine");
export const FLOW_RUNS_QUEUE_NAME = "flow-runs";
export const DEFAULT_FLOW_WORKER_CONCURRENCY = 4;
const MIN_CONCURRENCY = 3;
const MAX_CONCURRENCY = 6;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const LIVE_STATUS_TTL_SECONDS = 3600;
const TERMINAL_FALLBACK_TTL_SECONDS = 300;
const WORKER_LOCK_DURATION_MS = 300_000;
const WORKER_LOCK_RENEW_MS = 60_000;
const WORKER_STALLED_INTERVAL_MS = 60_000;

/**
 * Lazy production BullMQ adapter for FlowQueuePort (`flow-runs`).
 *
 * Loads `bullmq` and `#shared/redis` dynamically on first `enqueue` / `startConsumer` call
 * so importing `#flow-engine/tools` or calling `createFlowEngineSystem()` creates zero eager
 * sockets or timers.
 *
 * Production Readiness Note (Redis / BullMQ):
 * Before enabling `consumeJobs()` in production, verify Redis is configured with:
 *   - `maxmemory-policy noeviction` (prevents silent eviction of BullMQ job/lock keys or idempotency keys)
 *   - AOF/RDB persistence enabled for queue durability across Redis restarts.
 */
export class BullMQFlowQueueAdapter {
  constructor({ queueName = FLOW_RUNS_QUEUE_NAME } = {}) {
    this._queueName = queueName;
    this._queue = null;
    this._queuePromise = null;
    this._worker = null;
    this._workerPromise = null;
    this._stopRequested = false;
  }

  async _getQueue() {
    if (this._queue) return this._queue;
    if (!this._queuePromise) {
      this._queuePromise = Promise.all([import("bullmq"), import("#shared/redis")])
        .then(([{ Queue }, { redisConnection }]) => {
          const queue = new Queue(this._queueName, {
            connection: redisConnection,
            defaultJobOptions: {
              attempts: 1, // Single-attempt fail-fast: never auto-retry flow execution (ADR-0022)
              removeOnComplete: true,
              removeOnFail: true, // Never retain raw $trigger input/prompts in Redis on stalled/failed jobs
            },
          });
          queue.on("error", (err) => {
            logger.error(
              { event: "flow_queue.error", queue: this._queueName, err: err?.message || String(err) },
              "FLOW_QUEUE_ERROR"
            );
          });
          this._queue = queue;
          return queue;
        })
        .catch((err) => {
          this._queuePromise = null;
          throw err;
        });
    }
    return this._queuePromise;
  }

  async enqueue(job) {
    const queue = await this._getQueue();
    await queue.add(
      "run-flow",
      {
        ...job,
        _context: {
          ...(job?.traceContext || {}),
          userId: job?.userId ?? job?.traceContext?.userId,
          operation: "run-flow",
        },
      },
      {
        jobId: job?.runId,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      }
    );
  }

  async startConsumer(processor, { concurrency = DEFAULT_FLOW_WORKER_CONCURRENCY } = {}) {
    if (this._worker) return;
    if (this._workerPromise) return this._workerPromise;

    this._stopRequested = false;
    const promise = (async () => {
      const [{ Worker }, { workerRedisConnection }] = await Promise.all([
        import("bullmq"),
        import("#shared/redis"),
      ]);
      if (this._stopRequested) return;

      // Worker concurrency (3..6) is the sole execution cap; zero per-user throttling inside flow-engine.
      const wrappedProcessor = wrapWorkerJob("flow-worker", async (bullJob) => processor(bullJob.data));
      const worker = new Worker(this._queueName, wrappedProcessor, {
        connection: workerRedisConnection,
        concurrency,
        lockDuration: WORKER_LOCK_DURATION_MS,
        lockRenewTime: WORKER_LOCK_RENEW_MS,
        stalledInterval: WORKER_STALLED_INTERVAL_MS,
        maxStalledCount: 0, // ADR-0021/0022: never replay a stalled/crashed run
        removeOnComplete: true,
        removeOnFail: true,
      });

      worker.on("error", (err) => {
        logger.error(
          { event: "flow_worker.error", queue: this._queueName, err: err?.message || String(err) },
          "FLOW_WORKER_ERROR"
        );
      });

      worker.on("stalled", (jobId) => {
        logger.warn(
          { event: "flow_worker.stalled", queue: this._queueName, jobId },
          "FLOW_WORKER_JOB_STALLED_NO_REPLAY"
        );
      });

      if (this._stopRequested) {
        await worker.close();
        return;
      }
      this._worker = worker;
    })().finally(() => {
      if (this._workerPromise === promise) {
        this._workerPromise = null;
      }
    });

    this._workerPromise = promise;
    return promise;
  }

  async stopConsumer() {
    this._stopRequested = true;
    if (this._workerPromise) {
      try {
        await this._workerPromise;
      } catch {
        // Ignore startup error during shutdown teardown.
      }
    }
    if (!this._worker) return;
    const activeWorker = this._worker;
    this._worker = null;
    await activeWorker.close();
  }
}

function resolveConcurrency(rawConcurrency) {
  if (rawConcurrency === undefined) {
    return envConfig.flowWorkerConcurrency;
  }
  if (
    typeof rawConcurrency !== "number" ||
    !Number.isInteger(rawConcurrency) ||
    rawConcurrency < MIN_CONCURRENCY ||
    rawConcurrency > MAX_CONCURRENCY
  ) {
    throw new FlowValidationError(
      `Flow worker concurrency must be an integer between ${MIN_CONCURRENCY} and ${MAX_CONCURRENCY}`,
      { code: "FLOW_INVALID_CONCURRENCY", context: { concurrency: rawConcurrency } }
    );
  }
  return rawConcurrency;
}

function resolveSweepIntervalMs(rawInterval) {
  if (rawInterval === undefined) {
    return DEFAULT_SWEEP_INTERVAL_MS;
  }
  if (typeof rawInterval !== "number" || !Number.isInteger(rawInterval) || rawInterval < 0) {
    throw new FlowValidationError("Flow worker sweepIntervalMs must be a non-negative integer", {
      code: "FLOW_INVALID_SWEEP_INTERVAL",
      context: { sweepIntervalMs: rawInterval },
    });
  }
  return rawInterval;
}

export function createFlowWorkerController({
  registry,
  queue = null,
  activeRuns = null,
  runHistoryService,
  sweeper = null,
  models = null,
  clock,
}) {
  const resolvedSweeper =
    sweeper ||
    new StuckRunSweeperService({
      runHistoryService,
      activeRuns,
      clock,
    });

  let activeHandle = null;
  let running = false;
  let sweepTimer = null;
  let startPromise = null;
  let activeStartCancel = null;
  let activeSignalCleanup = null;
  let stopPromise = null;

  async function runJob(job) {
    if (!job || typeof job !== "object" || Array.isArray(job)) {
      throw new FlowValidationError("job must be a plain object", {
        code: "FLOW_INVALID_JOB",
      });
    }
    const {
      runId,
      userId,
      flowId = null,
      snapshot,
      flow,
      input = {},
      allowSystemNodes = false,
      idempotencyKey = null,
      traceContext = {},
    } = job;

    if (typeof runId !== "string" || !runId.trim()) {
      throw new FlowValidationError("job.runId must be a non-empty string", {
        code: "FLOW_INVALID_RUN_ID",
      });
    }
    if (typeof userId !== "string" || !userId.trim()) {
      throw new FlowValidationError("job.userId must be a non-empty string", {
        code: "FLOW_INVALID_USER_ID",
      });
    }

    const resolvedSnapshot =
      snapshot ??
      compileAndValidateFlow(flow, {
        registry,
        allowSystemNodes: allowSystemNodes === true,
      }).flow;

    const run = async () => {
      const startedAt = new Date(clock.now()).toISOString();
      if (activeRuns) {
        try {
          await activeRuns.updateLiveStatus(
            runId,
            { status: "running", startedAt },
            LIVE_STATUS_TTL_SECONDS
          );
        } catch (err) {
          logger.warn({ runId, userId, err }, "FLOW_LIVE_STATUS_MARK_RUNNING_FAILED");
        }
      }

      const executor = new FlowExecutor({
        registry,
        models,
        clock,
        history: runHistoryService.asWriteOnlyPort(),
        onNodeStart: activeRuns
          ? async (nodeId) => {
              await activeRuns.updateLiveStatus(
                runId,
                { status: "running", currentNode: nodeId },
                LIVE_STATUS_TTL_SECONDS
              );
            }
          : null,
      });

      const outcome = await executor.execute({
        runId,
        userId,
        flowId,
        snapshot: resolvedSnapshot,
        input,
        allowSystemNodes: allowSystemNodes === true,
        idempotencyKey,
      });

      if (activeRuns) {
        if (outcome.historyPersisted === true) {
          try {
            await activeRuns.deleteLiveStatus(runId);
          } catch (err) {
            logger.warn({ runId, userId, err }, "FLOW_LIVE_STATUS_DELETE_FAILED");
          }
        } else {
          // Only write short-TTL terminal status record when DB finishRun failed transiently (zero prompts/inputs/outputs).
          try {
            await activeRuns.setLiveStatus(
              runId,
              {
                runId,
                userId,
                flowId,
                status: outcome.status,
                currentNode: null,
                startedAt: outcome.startedAt,
                finishedAt: outcome.finishedAt,
                createdAt: job.enqueuedAt ?? outcome.startedAt,
                errorSummary: sanitizeErrorSummary(outcome.errorSummary),
              },
              TERMINAL_FALLBACK_TTL_SECONDS
            );
          } catch (err) {
            logger.warn({ runId, userId, err }, "FLOW_LIVE_STATUS_TERMINAL_FALLBACK_FAILED");
          }
        }
      }

      return {
        runId,
        userId,
        flowId,
        status: outcome.status,
        isTerminal: true,
        currentNode: null,
        totalCostCredits: outcome.totalCostCredits,
        finalOutput: outcome.finalOutput,
        nodeSummaries: outcome.nodeSummaries,
        errorSummary: outcome.errorSummary,
        startedAt: outcome.startedAt,
        finishedAt: outcome.finishedAt,
        createdAt: job.enqueuedAt ?? outcome.startedAt,
      };
    };

    return runWithContext({ ...(traceContext || {}), runId, userId }, run);
  }

  async function stop() {
    if (stopPromise) {
      return stopPromise;
    }
    if (!running && !sweepTimer && !startPromise) return;

    stopPromise = (async () => {
      if (activeStartCancel) {
        activeStartCancel();
      }
      const inflightStart = startPromise;
      if (inflightStart) {
        try {
          await inflightStart;
        } catch {
          // Ignore startup failure while tearing down.
        }
      }
      running = false;
      activeHandle = null;
      if (activeSignalCleanup) {
        activeSignalCleanup();
        activeSignalCleanup = null;
      }
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      await resolvedSweeper.waitForIdle();
      if (queue) {
        await queue.stopConsumer();
      }
      logger.info({}, "FLOW_WORKER_STOPPED");
    })().finally(() => {
      stopPromise = null;
    });

    return stopPromise;
  }

  async function consumeJobs(handlerOrOpts = undefined, maybeOpts = undefined) {
    let handler = runJob;
    let opts = {};

    if (typeof handlerOrOpts === "function") {
      handler = handlerOrOpts;
      if (maybeOpts !== undefined && maybeOpts !== null) {
        if (typeof maybeOpts !== "object" || Array.isArray(maybeOpts)) {
          throw new FlowValidationError("consumeJobs options must be a plain object", {
            code: "FLOW_INVALID_CONSUME_OPTIONS",
          });
        }
        opts = maybeOpts;
      }
    } else if (handlerOrOpts !== undefined && handlerOrOpts !== null) {
      if (typeof handlerOrOpts !== "object" || Array.isArray(handlerOrOpts)) {
        throw new FlowValidationError("consumeJobs expects a job handler function or options object", {
          code: "FLOW_INVALID_JOB_HANDLER",
        });
      }
      opts = handlerOrOpts;
      if (opts.handler !== undefined) {
        if (typeof opts.handler !== "function") {
          throw new FlowValidationError("consumeJobs handler must be a function", {
            code: "FLOW_INVALID_JOB_HANDLER",
          });
        }
        handler = opts.handler;
      }
    }

    if (!queue) {
      throw new FlowInfrastructureError("Flow queue port is not configured", {
        code: "FLOW_QUEUE_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
      });
    }
    if (!activeRuns) {
      throw new FlowInfrastructureError("Flow activeRuns store port is not configured", {
        code: "FLOW_ACTIVE_RUNS_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
      });
    }
    runHistoryService.assertConfigured();

    if (running && activeHandle && !stopPromise) {
      return activeHandle;
    }
    if (startPromise && !stopPromise) {
      return startPromise;
    }
    if (stopPromise) {
      await stopPromise;
      if (running && activeHandle) return activeHandle;
      if (startPromise) return startPromise;
    }

    const concurrency = resolveConcurrency(opts?.concurrency);
    const sweepIntervalMs = resolveSweepIntervalMs(opts?.sweepIntervalMs);
    const runInitialSweep = opts?.runInitialSweep === undefined ? true : Boolean(opts.runInitialSweep);
    const signal = opts?.signal ?? null;

    if (signal?.aborted) {
      return Object.freeze({
        get isRunning() {
          return false;
        },
        concurrency,
        sweepNow: () => resolvedSweeper.sweepNow(),
        stop,
      });
    }

    let cancelled = false;
    const cancelStart = () => {
      cancelled = true;
    };
    activeStartCancel = cancelStart;

    let signalCleanup = null;
    if (signal && typeof signal.addEventListener === "function") {
      const onAbort = () => {
        cancelStart();
        void stop();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      signalCleanup = () => signal.removeEventListener("abort", onAbort);
      activeSignalCleanup = signalCleanup;
    }

    const currentStart = (async () => {
      let consumerStarted = false;
      try {
        if (runInitialSweep) {
          await resolvedSweeper.sweepSafe("boot");
        }
        if (cancelled) {
          if (signalCleanup) {
            signalCleanup();
            if (activeSignalCleanup === signalCleanup) activeSignalCleanup = null;
          }
          return Object.freeze({
            get isRunning() {
              return false;
            },
            concurrency,
            sweepNow: () => resolvedSweeper.sweepNow(),
            stop,
          });
        }

        await queue.startConsumer(handler, { concurrency });
        consumerStarted = true;

        if (cancelled) {
          await queue.stopConsumer();
          if (signalCleanup) {
            signalCleanup();
            if (activeSignalCleanup === signalCleanup) activeSignalCleanup = null;
          }
          return Object.freeze({
            get isRunning() {
              return false;
            },
            concurrency,
            sweepNow: () => resolvedSweeper.sweepNow(),
            stop,
          });
        }

        running = true;

        if (sweepIntervalMs > 0 && !envConfig.disableInProcessReaper) {
          sweepTimer = setInterval(() => {
            void resolvedSweeper.sweepSafe("interval");
          }, sweepIntervalMs);
          sweepTimer.unref?.();
        }

        activeHandle = Object.freeze({
          get isRunning() {
            return running;
          },
          concurrency,
          sweepNow: () => resolvedSweeper.sweepNow(),
          stop,
        });

        logger.info({ concurrency, sweepIntervalMs }, "FLOW_WORKER_STARTED");
        return activeHandle;
      } catch (err) {
        if (consumerStarted) {
          try {
            await queue.stopConsumer();
          } catch {
            // Best-effort cleanup on failed start.
          }
        }
        throw err;
      } finally {
        if (startPromise === currentStart) {
          startPromise = null;
        }
        if (activeStartCancel === cancelStart) {
          activeStartCancel = null;
        }
      }
    })();

    startPromise = currentStart;
    return currentStart;
  }

  return Object.freeze({ consumeJobs, runJob, stop });
}
