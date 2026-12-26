import "dotenv/config";
import "./src/container.js";
import { createLogger } from "#shared";
import { consumeJobs, runJob } from "#flow-engine/tools";

const logger = createLogger("flow-worker");

export const flowWorker = await consumeJobs((job) => runJob(job));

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
