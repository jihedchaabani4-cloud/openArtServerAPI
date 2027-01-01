/**
 * @owns Periodic and on-demand sweeping of stuck running runs (with live-status reconciliation & crash forensics) and orphaned pending zombies.
 */
import { createLogger } from "#shared";
import { FlowTimeoutError } from "../errors.js";

const logger = createLogger("flow-engine");

export const STUCK_RUN_THRESHOLD_MS = 30 * 60 * 1000;
export const STUCK_PENDING_THRESHOLD_MS = 60 * 60 * 1000;
const SWEEP_BATCH_LIMIT = 100;

export class StuckRunSweeperService {
  constructor({
    runHistoryService,
    activeRuns = null,
    queue = null,
    clock = { now: () => Date.now() },
    thresholdMs = STUCK_RUN_THRESHOLD_MS,
    pendingThresholdMs = STUCK_PENDING_THRESHOLD_MS,
  }) {
    this._runHistoryService = runHistoryService;
    this._activeRuns = activeRuns;
    this._queue = queue;
    this._clock = clock;
    this._thresholdMs = thresholdMs;
    this._pendingThresholdMs = pendingThresholdMs;
    this._inFlightSweep = null;
  }

  async _cleanupRedisRunKeys(runId) {
    if (!this._activeRuns) return;
    try {
      await this._activeRuns.deleteLiveStatus(runId);
    } catch (err) {
      logger.warn({ runId, err }, "FLOW_STUCK_RUN_LIVE_STATUS_DELETE_FAILED");
    }
    if (typeof this._activeRuns.clearCancel === "function") {
      try {
        await this._activeRuns.clearCancel(runId);
      } catch (err) {
        logger.warn({ runId, err }, "FLOW_STUCK_RUN_CANCEL_CLEAR_FAILED");
      }
    }
  }

  async _reconcileFromLive(runId, live, finishedAt) {
    try {
      const reconcileRes = await this._runHistoryService.finishRun({
        runId,
        status: live.status,
        finalOutput: null,
        nodeSummaries: live.nodeSummaries ?? {},
        totalCostCredits: 0,
        errorSummary: live.errorSummary ?? null,
        finishedAt: live.finishedAt ?? finishedAt,
      });
      await this._cleanupRedisRunKeys(runId);
      if (reconcileRes?.persisted === true) {
        logger.info({ runId, status: live.status }, "FLOW_STUCK_RUN_RECONCILED_FROM_LIVE");
      }
    } catch (err) {
      logger.warn({ runId, err }, "FLOW_STUCK_RUN_RECONCILE_FAILED");
    }
  }

  async _sweepStuckRunning(nowMs, finishedAt) {
    const cutoffIso = new Date(nowMs - this._thresholdMs).toISOString();
    const baseErrorSummary = new FlowTimeoutError(
      "Flow run exceeded 30-minute maximum execution duration without completing",
      { code: "FLOW_RUN_STUCK_TIMEOUT" }
    ).toSummary();

    const sweptRunIds = [];

    if (
      typeof this._runHistoryService.supportsPerRunStuckSweep === "function" &&
      this._runHistoryService.supportsPerRunStuckSweep()
    ) {
      const staleIds = await this._runHistoryService.findStuckRunningRunIds({
        cutoffIso,
        limit: SWEEP_BATCH_LIMIT,
      });

      for (const runId of staleIds) {
        let live = null;
        if (this._activeRuns && typeof this._activeRuns.getLiveStatus === "function") {
          try {
            live = await this._activeRuns.getLiveStatus(runId);
          } catch (err) {
            logger.warn({ runId, err }, "FLOW_STUCK_RUN_LIVE_READ_FAILED");
          }
        }

        if (live && (live.status === "completed" || live.status === "failed")) {
          await this._reconcileFromLive(runId, live, finishedAt);
          continue;
        }

        const lastNodeId =
          typeof live?.currentNode === "string" && live.currentNode.trim()
            ? live.currentNode.trim()
            : null;
        const marked = await this._runHistoryService.markStuckRunById({
          runId,
          cutoffIso,
          finishedAt,
          errorSummary: { ...baseErrorSummary, nodeId: lastNodeId },
        });
        if (marked) {
          sweptRunIds.push(runId);
          await this._cleanupRedisRunKeys(runId);
        }
      }
    } else {
      const { runIds } = await this._runHistoryService.markStuckFailed({
        cutoffIso,
        finishedAt,
        errorSummary: baseErrorSummary,
      });
      for (const runId of runIds) {
        sweptRunIds.push(runId);
        await this._cleanupRedisRunKeys(runId);
      }
    }

    if (sweptRunIds.length > 0) {
      logger.warn(
        { sweptCount: sweptRunIds.length, runIds: sweptRunIds, cutoffIso },
        "FLOW_STUCK_RUNS_SWEPT"
      );
    }

    return sweptRunIds;
  }

  async _sweepStuckPending(nowMs, finishedAt) {
    if (
      typeof this._runHistoryService.supportsPendingZombieSweep !== "function" ||
      !this._runHistoryService.supportsPendingZombieSweep() ||
      typeof this._queue?.hasQueuedOrActiveJob !== "function"
    ) {
      return [];
    }

    const pendingCutoffIso = new Date(nowMs - this._pendingThresholdMs).toISOString();
    const candidates = await this._runHistoryService.findStuckPendingRuns({
      cutoffIso: pendingCutoffIso,
      limit: SWEEP_BATCH_LIMIT,
    });

    const sweptPendingIds = [];
    const pendingErrorSummary = {
      code: "FLOW_RUN_STUCK_PENDING",
      kind: "transient",
      message: "Flow run remained pending past maximum queue age without an active queue job",
      nodeId: null,
    };

    for (const row of candidates) {
      const runId = row?.id;
      if (!runId) continue;

      let hasJob = true;
      try {
        hasJob = await this._queue.hasQueuedOrActiveJob(runId);
      } catch (err) {
        // Fail safe during Redis outage: never kill potentially healthy queued jobs.
        logger.warn({ runId, err }, "FLOW_PENDING_SWEEP_QUEUE_CHECK_FAILED");
        continue;
      }

      if (hasJob) continue;

      let live = null;
      if (this._activeRuns && typeof this._activeRuns.getLiveStatus === "function") {
        try {
          live = await this._activeRuns.getLiveStatus(runId);
        } catch (err) {
          // Fail safe during Redis outage: skip candidate on this tick.
          logger.warn({ runId, err }, "FLOW_PENDING_SWEEP_LIVE_READ_FAILED");
          continue;
        }
      }

      if (live?.status === "running") continue;

      if (live && (live.status === "completed" || live.status === "failed")) {
        await this._reconcileFromLive(runId, live, finishedAt);
        continue;
      }

      const marked = await this._runHistoryService.markStuckPendingById({
        runId,
        cutoffIso: pendingCutoffIso,
        finishedAt,
        errorSummary: pendingErrorSummary,
      });
      if (!marked) continue;

      sweptPendingIds.push(runId);
      await this._cleanupRedisRunKeys(runId);

      if (
        row.client_idempotency_key &&
        row.user_id &&
        typeof this._activeRuns?.releaseIdempotency === "function"
      ) {
        try {
          await this._activeRuns.releaseIdempotency(row.user_id, row.client_idempotency_key, runId);
        } catch (err) {
          logger.warn(
            { runId, userId: row.user_id, err },
            "FLOW_PENDING_SWEEP_IDEMPOTENCY_RELEASE_FAILED"
          );
        }
      }
    }

    if (sweptPendingIds.length > 0) {
      logger.warn(
        { sweptCount: sweptPendingIds.length, runIds: sweptPendingIds, cutoffIso: pendingCutoffIso },
        "FLOW_STUCK_PENDING_RUNS_SWEPT"
      );
    }

    return sweptPendingIds;
  }

  async _executeSweep() {
    const nowMs = this._clock.now();
    const finishedAt = new Date(nowMs).toISOString();

    const sweptRunIds = await this._sweepStuckRunning(nowMs, finishedAt);
    const sweptPendingIds = await this._sweepStuckPending(nowMs, finishedAt);
    const runIds = [...sweptRunIds, ...sweptPendingIds];

    return { sweptCount: runIds.length, runIds };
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
