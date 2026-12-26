import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./src/container.js";
import { createLogger, envConfig } from "#shared";
import { redisConnection, workerRedisConnection, waitForRedis } from "#shared/redis";
import { consumeJobs, runFlow } from "#flow-engine/tools";

const logger = createLogger("flow-worker");

/**
 * Prepares a dequeued Redis job and executes it exclusively through the base `runFlow` tool.
 * Guarantees live Redis status is always transitioned on both completion and unexpected throws.
 */
export async function executeFlowJob(job, live, { runFlowFn = runFlow, signal = null } = {}) {
  if (!job || typeof job !== "object") {
    throw new Error("Invalid flow job payload");
  }

  const runId = job.runId;
  const userId = job.userId;

  await live?.markRunning?.();

  try {
    const result = await runFlowFn({
      runId,
      userId,
      flowId: job.flowId ?? null,
      flow: job.snapshot ?? job.flow,
      input: job.input ?? {},
      allowSystemNodes: job.allowSystemNodes === true,
      idempotencyKey: job.idempotencyKey ?? null,
      recordHistory: true,
      onNodeStart: live?.markNode ? (nodeId) => live.markNode(nodeId) : null,
      signal,
    });
    await live?.complete?.(result);
    return result;
  } catch (err) {
    logger.error(
      { runId, userId, code: err?.code, err },
      "FLOW_WORKER_JOB_FAILED_PRE_COMPLETION"
    );
    await live?.complete?.({
      status: "failed",
      historyPersisted: false,
      errorSummary: {
        code: err?.code || "FLOW_EXECUTION_ERROR",
        kind: err?.kind === "transient" ? "transient" : "permanent",
        message: err?.message || "Flow job failed before completion",
        nodeId: err?.nodeId ?? null,
      },
    });
    throw err;
  }
}

async function closeRedisConnections() {
  await Promise.allSettled([
    redisConnection?.quit?.().catch(() => redisConnection?.disconnect?.()),
    workerRedisConnection?.quit?.().catch(() => workerRedisConnection?.disconnect?.()),
  ]);
}

/**
 * Boots the dedicated Flow Engine Worker process with pre-registered graceful shutdown hooks,
 * Redis readiness checks, and concurrent job consumption routed through `executeFlowJob -> runFlow`.
 */
export async function startFlowWorkerProcess(opts = {}) {
  const shutdownController = new AbortController();
  let activeWorker = null;
  let shuttingDown = false;

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal, pid: process.pid }, "Shutting down flow-worker gracefully");
    shutdownController.abort(new Error(`Worker shutdown requested (${signal})`));
    try {
      if (activeWorker) {
        await activeWorker.stop();
      }
      await closeRedisConnections();
      logger.info({ signal, pid: process.pid }, "Flow worker stopped cleanly");
      process.exit(0);
    } catch (err) {
      logger.error({ signal, pid: process.pid, err }, "Error during flow-worker graceful shutdown");
      process.exit(1);
    }
  };

  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  const [queueRedisReady, workerRedisReady] = await Promise.all([
    waitForRedis(5000, redisConnection),
    waitForRedis(5000, workerRedisConnection),
  ]);

  if (!queueRedisReady || !workerRedisReady) {
    logger.warn(
      { queueRedisReady, workerRedisReady },
      "Redis readiness wait timed out during flow-worker boot; continuing startup"
    );
  }

  activeWorker = await consumeJobs(
    (job, live) => executeFlowJob(job, live, { signal: shutdownController.signal }),
    { ...opts, signal: shutdownController.signal }
  );

  logger.info(
    {
      pid: process.pid,
      concurrency: activeWorker.concurrency,
      isRunning: activeWorker.isRunning,
    },
    "Flow worker ready and consuming flow-runs"
  );

  return activeWorker;
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

export let flowWorker = null;

if (isEntrypoint && !envConfig.isTest) {
  try {
    flowWorker = await startFlowWorkerProcess();
  } catch (err) {
    logger.fatal({ pid: process.pid, err }, "Flow worker failed to start");
    await closeRedisConnections();
    process.exit(1);
  }
}

export default startFlowWorkerProcess;
