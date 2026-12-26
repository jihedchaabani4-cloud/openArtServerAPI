import "dotenv/config";
import "./src/container.js";
import { createLogger } from "#shared";
import { consumeJobs, runFlow } from "#flow-engine/tools";

const logger = createLogger("flow-worker");

export const flowWorker = await consumeJobs(async (job, live) => {
  await live.markRunning();
  const result = await runFlow({
    runId: job.runId,
    userId: job.userId,
    flowId: job.flowId,
    flow: job.snapshot,
    input: job.input,
    allowSystemNodes: job.allowSystemNodes,
    idempotencyKey: job.idempotencyKey,
    recordHistory: true,
    onNodeStart: (nodeId) => live.markNode(nodeId),
  });
  await live.complete(result);
  return result;
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down flow-worker gracefully");
  try {
    await flowWorker.stop();
    process.exit(0);
  } catch (err) {
    logger.error({ signal, err }, "Error during flow-worker graceful shutdown");
    process.exit(1);
  }
}

process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

export default flowWorker;
