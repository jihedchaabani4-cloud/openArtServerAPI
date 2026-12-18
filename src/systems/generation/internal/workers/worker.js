import "dotenv/config";
import { useCaseWorker, handleUseCaseWorkerFailure } from "./useCaseWorker.js";
import { getSweepStalePlaceholders } from "../services/serviceAccessor.js";
import { createLogger, envConfig } from "#shared";

const workerLogger = createLogger("worker");

const SWEEPER_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

export async function startStalePlaceholderSweeper() {
  const sweepFn = getSweepStalePlaceholders();
  if (typeof sweepFn !== "function") {
    return;
  }

  workerLogger.info({ interval: SWEEPER_INTERVAL_MS }, "[Sweeper] Starting stale placeholder recovery loop");

  try {
    const count = await sweepFn();
    if (count > 0) {
      workerLogger.warn({ count }, `[Sweeper] Boot sweep: marked ${count} stale placeholder(s) failed`);
    }
  } catch (err) {
    workerLogger.error({ err: err.message }, "[Sweeper] Boot sweep failed");
  }

  // Supports DISABLE_IN_PROCESS_REAPER=true for multi-replica deployments
  if (!envConfig.disableInProcessReaper && !envConfig.isTest) {
    const timer = setInterval(async () => {
      try {
        await sweepFn();
      } catch (err) {
        workerLogger.error({ err: err.message }, "[Sweeper] Scheduled sweep failed");
      }
    }, SWEEPER_INTERVAL_MS);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }
}

if (!envConfig.isTest) {
  startStalePlaceholderSweeper();
}

export { useCaseWorker as worker, useCaseWorker, handleUseCaseWorkerFailure };
export default useCaseWorker;
