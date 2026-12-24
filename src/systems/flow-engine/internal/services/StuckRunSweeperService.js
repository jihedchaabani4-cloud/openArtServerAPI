/**
 * @owns Periodic and on-demand sweeping of flow runs stuck in running status beyond the 30-minute maximum duration.
 */
import { createLogger } from "#shared";
import { FlowTimeoutError } from "../errors.js";

const logger = createLogger("flow-engine");

export const STUCK_RUN_THRESHOLD_MS = 30 * 60 * 1000;

export class StuckRunSweeperService {
  constructor({
    runHistoryService,
    activeRuns = null,
    clock = { now: () => Date.now() },
    thresholdMs = STUCK_RUN_THRESHOLD_MS,
  }) {
    this._runHistoryService = runHistoryService;
    this._activeRuns = activeRuns;
    this._clock = clock;
    this._thresholdMs = thresholdMs;
    this._inFlightSweep = null;
  }

  async _executeSweep() {
    const nowMs = this._clock.now();
    const cutoffIso = new Date(nowMs - this._thresholdMs).toISOString();
    const finishedAt = new Date(nowMs).toISOString();
    const errorSummary = new FlowTimeoutError(
      "Flow run exceeded 30-minute maximum execution duration without completing",
      { code: "FLOW_RUN_STUCK_TIMEOUT" }
    ).toSummary();

    const { sweptCount, runIds } = await this._runHistoryService.markStuckFailed({
      cutoffIso,
      finishedAt,
      errorSummary,
    });

    if (this._activeRuns && runIds.length > 0) {
      for (const runId of runIds) {
        try {
          await this._activeRuns.deleteLiveStatus(runId);
        } catch (err) {
          logger.warn({ runId, err }, "FLOW_STUCK_RUN_LIVE_STATUS_DELETE_FAILED");
        }
      }
    }

    if (sweptCount > 0) {
      logger.warn({ sweptCount, runIds, cutoffIso }, "FLOW_STUCK_RUNS_SWEPT");
    }

    return { sweptCount, runIds };
  }

  async sweepNow() {
    if (this._inFlightSweep) {
      return this._inFlightSweep;
    }

    const sweepPromise = this._executeSweep().finally(() => {
      if (this._inFlightSweep === sweepPromise) {
        this._inFlightSweep = null;
      }
    });

    this._inFlightSweep = sweepPromise;
    return sweepPromise;
  }

  async sweepSafe(trigger = "interval") {
    try {
      return await this.sweepNow();
    } catch (err) {
      logger.error({ trigger, err }, "FLOW_STUCK_RUN_SWEEP_FAILED");
      return { sweptCount: 0, runIds: [] };
    }
  }

  async waitForIdle() {
    if (!this._inFlightSweep) return;
    try {
      await this._inFlightSweep;
    } catch {
      // Shutdown wait must not rethrow an already-logged sweep failure.
    }
  }
}

export default StuckRunSweeperService;
