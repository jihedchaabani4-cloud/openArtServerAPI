import "dotenv/config";
import "./src/container.js";
import { createLogger } from "#shared";
import { consumeJobs } from "#flow-engine/tools";

const DRAIN_TIMEOUT_MS = 25_000;
const FORCE_STOP_GRACE_MS = 5_000;
const logger = createLogger("flow-worker");
const worker = await consumeJobs();

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;

  let drainTimer = null;
  let forceTimer = null;
  let exitCode = 0;

  try {
    const drainPromise = worker.stop();
    const timedOut = await Promise.race([
      drainPromise.then(() => false),
      new Promise((resolve) => {
        drainTimer = setTimeout(() => resolve(true), DRAIN_TIMEOUT_MS);
        drainTimer.unref?.();
      }),
    ]);

    if (timedOut) {
      const forceTimedOut = await Promise.race([
        worker.stop({ abortActive: true }).then(() => false),
        new Promise((resolve) => {
          forceTimer = setTimeout(() => resolve(true), FORCE_STOP_GRACE_MS);
          forceTimer.unref?.();
        }),
      ]);
      if (forceTimedOut) {
        logger.error({ forceGraceMs: FORCE_STOP_GRACE_MS }, "FLOW_WORKER_FORCE_STOP_TIMED_OUT");
        exitCode = 1;
      }
    }
  } catch (err) {
    logger.error({ err }, "FLOW_WORKER_SHUTDOWN_FAILED");
    exitCode = 1;
  } finally {
    if (drainTimer) clearTimeout(drainTimer);
    if (forceTimer) clearTimeout(forceTimer);
    process.exit(exitCode);
  }
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
