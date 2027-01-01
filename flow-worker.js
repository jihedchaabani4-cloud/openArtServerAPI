import "dotenv/config";
import "./src/container.js";
import { consumeJobs } from "#flow-engine/tools";

const DRAIN_TIMEOUT_MS = 25_000;
const worker = await consumeJobs();

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;

  let drainTimer = null;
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
      await worker.stop({ abortActive: true });
    }
  } finally {
    if (drainTimer) clearTimeout(drainTimer);
  }

  process.exit(0);
};

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
