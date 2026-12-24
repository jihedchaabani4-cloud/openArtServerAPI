/**
 * Flow Worker lifecycle controller connecting FlowQueuePort -> per-run FlowExecutor.
 * Enforces explicit concurrency in 3..6, idempotent start/stop, and race-free
 * terminal transition (finishRun DB write before deleting Redis live status).
 */
import { createLogger, runWithContext } from "#shared";
import { FlowExecutor } from "../core/FlowExecutor.js";
import { FlowInfrastructureError, FlowValidationError } from "../errors.js";
import { sanitizeErrorSummary } from "../services/RunHistoryService.js";

const logger = createLogger("flow-engine");
export const DEFAULT_FLOW_WORKER_CONCURRENCY = 4;
const MIN_CONCURRENCY = 3;
const MAX_CONCURRENCY = 6;
const TERMINAL_FALLBACK_TTL_SECONDS = 300;

function resolveConcurrency(rawConcurrency) {
  if (rawConcurrency === undefined) {
    return DEFAULT_FLOW_WORKER_CONCURRENCY;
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

export function createFlowWorkerController({ registry, queue = null, activeRuns = null, runHistoryService, models = null, clock }) {
  let activeHandle = null;
  let running = false;

  async function processJob(job) {
    const {
      runId,
      userId,
      flowId = null,
      snapshot,
      input = {},
      allowSystemNodes = false,
      idempotencyKey = null,
      traceContext = {},
    } = job;
    const run = async () => {
      const startedAt = new Date(clock.now()).toISOString();
      if (activeRuns) {
        try {
          await activeRuns.updateLiveStatus(runId, { status: "running", startedAt });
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
              await activeRuns.updateLiveStatus(runId, { status: "running", currentNode: nodeId });
            }
          : null,
      });

      const outcome = await executor.execute({
        runId,
        userId,
        flowId,
        snapshot,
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
    };

    return runWithContext({ ...(traceContext || {}), runId, userId }, run);
  }

  async function stop() {
    if (!running) return;
    running = false;
    activeHandle = null;
    if (queue) {
      await queue.stopConsumer();
    }
    logger.info({}, "FLOW_WORKER_STOPPED");
  }

  async function start(opts = {}) {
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
    if (running && activeHandle) {
      return activeHandle;
    }

    const concurrency = resolveConcurrency(opts?.concurrency);
    await queue.startConsumer(processJob, { concurrency });
    running = true;

    activeHandle = Object.freeze({
      get isRunning() {
        return running;
      },
      concurrency,
      async sweepNow() {
        return { sweptCount: 0, runIds: [] };
      },
      stop,
    });

    logger.info({ concurrency }, "FLOW_WORKER_STARTED");
    return activeHandle;
  }

  return Object.freeze({ start, stop });
}
