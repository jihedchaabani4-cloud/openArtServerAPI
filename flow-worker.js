import "dotenv/config";
import "./src/container.js";
import { consumeJobs, runFlow } from "#flow-engine/tools";

const worker = await consumeJobs(async (job, live) => {
  await live.markRunning();
  const result = await runFlow({
    runId: job.runId,
    userId: job.userId,
    flowId: job.flowId,
    flow: job.snapshot ?? job.flow,
    preloadedSubflows: job.preloadedSubflows ?? null,
    input: job.input,
    allowSystemNodes: job.allowSystemNodes,
    idempotencyKey: job.idempotencyKey,
    recordHistory: true,
    onNodeStart: (nodeId) => live.markNode(nodeId),
  });
  await live.complete(result);
  return result;
});

const shutdown = async () => {
  await worker.stop();
  process.exit(0);
};

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
