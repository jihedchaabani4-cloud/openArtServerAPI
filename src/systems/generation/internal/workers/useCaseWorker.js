import "dotenv/config";
import { EventEmitter } from "node:events";
import { Worker } from "bullmq";
import { wrapWorkerJob, createLogger, LogEvents, envConfig, normalizeErrorCode } from "#shared";
import { workerRedisConnection } from "#shared/redis";
import { createWorkflowEngine } from "#workflow-engine/tools";
import {
  settleCredits as defaultSettleCredits,
  rollbackCredits as defaultRollbackCredits,
  extendHold as defaultExtendHold,
} from "#billing/tools";
import { USECASE_QUEUE_NAME } from "../services/WorkflowDispatchService.js";
import {
  getMarkMediaFailed,
  getWorkflowAdapters,
  getGenerationRepo,
  getFailedOpsService,
} from "../services/serviceAccessor.js";
import { GenerationError, sanitizeClientError } from "../errors.js";

const workerLogger = createLogger("worker");

export const HOLD_HEARTBEAT_INTERVAL_MS = 240_000; // 4 minutes
export const HOLD_EXTEND_TTL_SECONDS = 300;        // 5 minutes

const REQUIRED_WORKER_ADAPTER_KEYS = Object.freeze([
  "getCharacterPromptContext",
  "getElementPromptContext",
  "getMediaById",
  "getMediaUrls",
  "completeMedia",
  "persistExternalMedia",
  "assertOwns",
  "assertOwnsAny",
]);

function extractJobBillingMeta(job) {
  const data = job?.data || {};
  const serverContext = data.serverContext || null;
  const generationId = data.generationId || serverContext?.generationId || null;
  const billingReferenceId = data.billingReferenceId || serverContext?.billingReferenceId || null;
  const rawCredits = data.creditsHeld ?? serverContext?.creditsHeld ?? 0;
  const creditsHeld = Number.isFinite(Number(rawCredits)) ? Number(rawCredits) : 0;
  return {
    generationId,
    billingReferenceId,
    creditsHeld,
  };
}

async function recordFailedBillingOpSafe(
  failedOpsService,
  { operationType, referenceId, userId, amount, payload, failureReason }
) {
  if (!failedOpsService || typeof failedOpsService.record !== "function") {
    return;
  }
  try {
    await failedOpsService.record({
      operationType,
      referenceId,
      userId,
      amount,
      payload,
      failureReason,
    });
  } catch (recordErr) {
    workerLogger.error(
      {
        event: "billing.failed_ops_record_error",
        operationType,
        referenceId,
        err: recordErr?.message || String(recordErr),
      },
      `[UseCaseWorker] Failed to persist failed ${operationType} op for "${referenceId}"`
    );
  }
}

async function rollbackBillingAndFailGeneration({
  job,
  err,
  generationId,
  billingReferenceId,
  creditsHeld,
  userId,
  workflowId,
  generationRepo,
  failedOpsService,
  rollbackCredits,
  fallbackCode = "generation_failed",
  fallbackMessage = "Generation failed due to an unexpected internal error. Your credits have been refunded.",
}) {
  if (billingReferenceId && typeof rollbackCredits === "function") {
    try {
      await rollbackCredits(billingReferenceId);
    } catch (rollbackErr) {
      workerLogger.error(
        {
          event: "billing.rollback_failed",
          billingReferenceId,
          generationId,
          userId,
          creditsHeld,
          jobId: job?.id ?? null,
          err: rollbackErr?.message || String(rollbackErr),
        },
        `[UseCaseWorker] CRITICAL: Failed to rollback credit hold "${billingReferenceId}"`
      );
      await recordFailedBillingOpSafe(failedOpsService, {
        operationType: "ROLLBACK",
        referenceId: billingReferenceId,
        userId,
        amount: creditsHeld,
        payload: {
          generationId,
          workflowId,
          jobId: job?.id ?? null,
          reason: "worker_failure",
        },
        failureReason: rollbackErr?.message || String(rollbackErr),
      });
    }
  }

  if (generationId && typeof generationRepo?.markFailed === "function") {
    const sanitized = err ? sanitizeClientError(err) : null;
    const errorCode =
      normalizeErrorCode(sanitized?.code || err?.code || fallbackCode) || "generation_failed";
    const errorMessage = sanitized?.userMessage || fallbackMessage;

    try {
      await generationRepo.markFailed(generationId, {
        errorCode,
        errorMessage,
        completedAt: new Date().toISOString(),
      });
    } catch (repoErr) {
      workerLogger.error(
        {
          event: "generation.mark_failed_error",
          generationId,
          jobId: job?.id ?? null,
          err: repoErr?.message || String(repoErr),
        },
        `[UseCaseWorker] Failed to mark generation "${generationId}" as failed`
      );
    }
  }
}

/**
 * Creates Generation's pending-media failure handler scoped strictly to explicit
 * `serverContext.mediaIds` (never touching generic read-only `input.media_id`).
 * Formats client-facing credit-refund copy using Generation's `sanitizeClientError`.
 *
 * @param {{ markMediaFailed: Function }} deps
 */
export function createGenerationFailureHandler({ markMediaFailed }) {
  return async function onGenerationFailure({
    stage = "execute",
    runId = null,
    workflowId = null,
    serverContext = null,
    errorCode = null,
    errorMessage = null,
    error = null,
  } = {}) {
    if (typeof markMediaFailed !== "function") {
      return;
    }

    const rawIds = Array.isArray(serverContext?.mediaIds) ? serverContext.mediaIds : [];
    const mediaIds = [...new Set(rawIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
    if (mediaIds.length === 0) {
      return;
    }

    const sanitized = error ? sanitizeClientError(error) : null;
    const finalErrorCode = sanitized?.code || errorCode || "GENERATION_FAILED";
    const finalErrorMessage =
      sanitized?.userMessage ||
      errorMessage ||
      "Generation failed due to an unexpected internal error. Your credits have been refunded.";

    for (const mediaId of mediaIds) {
      try {
        await markMediaFailed({
          mediaId,
          errorMessage: finalErrorMessage,
          errorCode: finalErrorCode,
        });
      } catch (cleanupErr) {
        workerLogger.warn(
          { stage, runId, workflowId, mediaId, err: cleanupErr?.message },
          "[UseCaseWorker] Failed to mark pending media as failed during failure hook"
        );
      }
    }
  };
}

/**
 * Ensures the workflow worker only boots after `src/container.js` has wired
 * Generation's `markMediaFailed` adapter and all required workflow domain adapters.
 */
export function assertWorkerConfigured() {
  const markMediaFailed = getMarkMediaFailed();
  if (typeof markMediaFailed !== "function") {
    throw new GenerationError(
      "WORKER_NOT_CONFIGURED",
      'markMediaFailed is not configured in generation serviceAccessor. Start the worker via root "worker.js" (npm run start:worker / npm run dev:worker) so src/container.js wires all systems first.',
      { statusCode: 500 }
    );
  }

  const workflowAdapters = getWorkflowAdapters();
  const missingAdapters = REQUIRED_WORKER_ADAPTER_KEYS.filter(
    (key) => typeof workflowAdapters?.[key] !== "function"
  );
  const hasPrimaryMediaAdapter =
    typeof workflowAdapters?.getAssetPrimaryMedia === "function" ||
    typeof workflowAdapters?.getWorkflowPrimaryMedia === "function";
  if (!hasPrimaryMediaAdapter) {
    missingAdapters.push("getAssetPrimaryMedia");
  }
  if (missingAdapters.length > 0) {
    throw new GenerationError(
      "WORKER_NOT_CONFIGURED",
      `Workflow adapters are not configured in generation serviceAccessor (missing: ${missingAdapters.join(", ")}). Start the worker via root "worker.js" so src/container.js wires all systems first.`,
      { statusCode: 500 }
    );
  }

  return { markMediaFailed, workflowAdapters };
}

if (!envConfig.isTest) {
  assertWorkerConfigured();
  workerLogger.info(
    {
      event: "worker.start",
      queue: USECASE_QUEUE_NAME,
      concurrency: envConfig.useCaseWorkerConcurrency,
    },
    `Dedicated Workflow Execution Worker listening on Redis queue: "${USECASE_QUEUE_NAME}"`
  );
}

/**
 * Processes a single queued workflow job by spawning a fresh isolated ExecutionEngine
 * instance from `#workflow-engine/tools` (sharing the frozen singleton NodeRegistry
 * and cached GraphCompiler) with Generation's scoped pending-media failure handler
 * and real two-phase Billing hold heartbeat / settlement / rollback lifecycle.
 */
export async function processUseCaseJob(
  job,
  {
    engineFactory = createWorkflowEngine,
    generationRepo = undefined,
    failedOpsService = undefined,
    settleCredits = defaultSettleCredits,
    rollbackCredits = defaultRollbackCredits,
    extendHold = defaultExtendHold,
    heartbeatIntervalMs = HOLD_HEARTBEAT_INTERVAL_MS,
  } = {}
) {
  const { markMediaFailed, workflowAdapters } = assertWorkerConfigured();

  const {
    workflow = null,
    useCaseId,
    workflowId,
    input = {},
    userId = null,
    executionId = null,
    workflowRunId = null,
    serverContext = null,
  } = job?.data || {};

  const { generationId, billingReferenceId, creditsHeld } = extractJobBillingMeta(job);
  const hasGenerationLifecycle = Boolean(generationId || billingReferenceId);
  const resolvedGenerationRepo = generationRepo !== undefined ? generationRepo : getGenerationRepo();
  const resolvedFailedOps = failedOpsService !== undefined ? failedOpsService : getFailedOpsService();
  const effectiveWorkflowId = useCaseId || workflow?.id || workflowId || null;

  // 1. Mark generation as `processing` if tracked (and abort cleanly if already canceled)
  if (generationId && typeof resolvedGenerationRepo?.markProcessing === "function") {
    const marked = await resolvedGenerationRepo.markProcessing(generationId, {
      startedAt: new Date().toISOString(),
    });
    if (marked === null && typeof resolvedGenerationRepo.findById === "function") {
      const existing = await resolvedGenerationRepo.findById(generationId).catch(() => null);
      if (existing && existing.status === "canceled") {
        workerLogger.info(
          { event: "generation.skipped_canceled", generationId, jobId: job?.id ?? null },
          `[UseCaseWorker] Skipping workflow execution for canceled generation "${generationId}"`
        );
        return {
          status: "canceled",
          generationId,
          skipped: true,
        };
      }
    }
  }

  const runId = workflowRunId || executionId || generationId || null;
  const onFailure = createGenerationFailureHandler({ markMediaFailed });
  const engine = engineFactory({
    adapters: workflowAdapters,
    onFailure,
  });

  workerLogger.debug(
    {
      useCaseId,
      workflowId,
      generationId,
      billingReferenceId,
      assetId: serverContext?.assetId ?? null,
      userId,
      executionId,
      workflowRunId,
      jobId: job?.id,
    },
    `Processing workflow "${effectiveWorkflowId}"`
  );

  // 2. Start hold-extension heartbeat timer every 4 min (non-fatal on error; cleared in finally)
  let heartbeatTimer = null;
  if (billingReferenceId && typeof extendHold === "function") {
    const intervalMs =
      Number.isFinite(Number(heartbeatIntervalMs)) && Number(heartbeatIntervalMs) > 0
        ? Number(heartbeatIntervalMs)
        : HOLD_HEARTBEAT_INTERVAL_MS;
    heartbeatTimer = setInterval(() => {
      Promise.resolve(extendHold(billingReferenceId, HOLD_EXTEND_TTL_SECONDS)).catch((extendErr) => {
        workerLogger.warn(
          {
            event: "billing.extend_hold_failed",
            billingReferenceId,
            generationId,
            jobId: job?.id ?? null,
            err: extendErr?.message || String(extendErr),
          },
          `[UseCaseWorker] Non-fatal hold extension failure for "${billingReferenceId}"`
        );
      });
    }, intervalMs);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }
  }

  try {
    // 3. Execute DAG via queue-free #workflow-engine/tools
    const result = await engine.runWorkflow(workflow || useCaseId || workflowId, input, {
      userId,
      executionId: executionId || runId,
      runId,
      jobId: job?.id ?? null,
      serverContext,
    });

    // 4. On Success: settle credit hold + mark generation succeeded
    if (billingReferenceId && typeof settleCredits === "function") {
      try {
        await settleCredits(billingReferenceId);
      } catch (settleErr) {
        workerLogger.error(
          {
            event: "billing.settle_failed",
            billingReferenceId,
            generationId,
            userId,
            creditsHeld,
            jobId: job?.id ?? null,
            err: settleErr?.message || String(settleErr),
          },
          `[UseCaseWorker] CRITICAL: Failed to settle credit hold "${billingReferenceId}" after workflow succeeded`
        );
        await recordFailedBillingOpSafe(resolvedFailedOps, {
          operationType: "COMMIT",
          referenceId: billingReferenceId,
          userId,
          amount: creditsHeld,
          payload: {
            generationId,
            workflowId: effectiveWorkflowId,
            jobId: job?.id ?? null,
          },
          failureReason: settleErr?.message || String(settleErr),
        });
      }
    }

    if (generationId && typeof resolvedGenerationRepo?.markSucceeded === "function") {
      try {
        await resolvedGenerationRepo.markSucceeded(generationId, {
          creditsCharged: creditsHeld,
          completedAt: new Date().toISOString(),
        });
      } catch (repoErr) {
        workerLogger.error(
          {
            event: "generation.mark_succeeded_error",
            generationId,
            jobId: job?.id ?? null,
            err: repoErr?.message || String(repoErr),
          },
          `[UseCaseWorker] Failed to mark generation "${generationId}" as succeeded`
        );
      }
    }

    return result;
  } catch (err) {
    // 5. On Failure: rollback credit hold + mark generation failed (media already marked failed by engine onFailure or below)
    if (hasGenerationLifecycle) {
      if (!err?.errorReport) {
        await onFailure({
          stage: "execute",
          runId,
          workflowId: effectiveWorkflowId,
          serverContext,
          errorCode: err?.code || "GENERATION_FAILED",
          errorMessage: err?.message || "Generation failed.",
          error: err,
        });
      }

      await rollbackBillingAndFailGeneration({
        job,
        err,
        generationId,
        billingReferenceId,
        creditsHeld,
        userId,
        workflowId: effectiveWorkflowId,
        generationRepo: resolvedGenerationRepo,
        failedOpsService: resolvedFailedOps,
        rollbackCredits,
      });

      if (err && typeof err === "object") {
        err._generationCleanupDone = true;
      }
    }
    throw err;
  } finally {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
  }
}

/**
 * BullMQ worker configuration for long-running workflow jobs.
 * - `concurrency`: bounded via `USECASE_WORKER_CONCURRENCY` (default 6)
 * - `lockDuration: 300_000` (5 min) with `lockRenewTime: 60_000` (1 min) prevents false stalls.
 * - `maxStalledCount: 0` fails closed so a stalled worker NEVER re-runs a job twice.
 */
export const USECASE_WORKER_OPTIONS = Object.freeze({
  concurrency: envConfig.useCaseWorkerConcurrency,
  lockDuration: 300_000,
  lockRenewTime: 60_000,
  stalledInterval: 60_000,
  maxStalledCount: 0,
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 500 },
});

/**
 * Dedicated Universal Workflow Execution Worker
 */
export const useCaseWorker = envConfig.isTest
  ? Object.assign(new EventEmitter(), { close: async () => {} })
  : new Worker(USECASE_QUEUE_NAME, wrapWorkerJob("usecase-worker", processUseCaseJob), {
      connection: workerRedisConnection,
      ...USECASE_WORKER_OPTIONS,
    });

useCaseWorker.on("error", (err) => {
  workerLogger.error(
    { event: "usecase_worker.error", err: err?.message || String(err) },
    `[UseCaseWorker] Redis worker error: ${err?.message || String(err)}`
  );
});

useCaseWorker.on("stalled", (jobId) => {
  workerLogger.warn(
    { event: "usecase_worker.stalled", jobId },
    `[UseCaseWorker] Job #${jobId} stalled (maxStalledCount=0; failing closed without re-execution)`
  );
});

if (!envConfig.isTest) {
  useCaseWorker.on("active", (job) => {
    workerLogger.debug({ event: LogEvents.JOB_STARTED, jobId: job.id }, `Job #${job.id} activated on Redis`);
  });

  useCaseWorker.on("completed", (job) => {
    workerLogger.debug({ event: LogEvents.JOB_COMPLETED, jobId: job.id }, `Job #${job.id} marked as COMPLETED`);
  });

  useCaseWorker.on("failed", handleUseCaseWorkerFailure);
}

/**
 * Worker crash / unhandled exception recovery handler.
 * If `ExecutionEngine.runWorkflow` (and `processUseCaseJob`) already handled the error,
 * skips duplicate cleanup. Otherwise marks pending media failed, rolls back any active
 * credit hold (idempotently, with `failedOpsService` fallback), and marks the generation `failed`.
 */
export async function handleUseCaseWorkerFailure(
  job,
  err,
  {
    generationRepo = undefined,
    failedOpsService = undefined,
    rollbackCredits = defaultRollbackCredits,
  } = {}
) {
  const { generationId, billingReferenceId, creditsHeld } = extractJobBillingMeta(job);
  const hasGenerationLifecycle = Boolean(generationId || billingReferenceId);
  const alreadyCleaned = Boolean(err?._generationCleanupDone);

  if (err?.errorReport && (!hasGenerationLifecycle || alreadyCleaned)) {
    workerLogger.debug(
      { event: LogEvents.JOB_FAILED, jobId: job?.id, err },
      `[Worker] Job #${job?.id} failed with errorReport — cleanup already done by ExecutionEngine.runWorkflow.`
    );
    return;
  }

  workerLogger.error({ event: LogEvents.JOB_FAILED, jobId: job?.id, err }, `Job #${job?.id} FAILED: ${err?.message}`);

  if (!err?.errorReport) {
    workerLogger.warn(
      { jobId: job?.id, generationId, billingReferenceId },
      `[Worker] Job #${job?.id} failed without errorReport — Worker failure detected. Marking pending media failed.`
    );

    const markMediaFailed = getMarkMediaFailed();
    if (typeof markMediaFailed === "function") {
      const onFailure = createGenerationFailureHandler({ markMediaFailed });
      await onFailure({
        stage: "worker_crash",
        jobId: job?.id ?? null,
        runId: job?.data?.workflowRunId || job?.data?.executionId || generationId || null,
        workflowId: job?.data?.useCaseId || job?.data?.workflowId || null,
        userId: job?.data?.userId || null,
        input: job?.data?.input || {},
        serverContext: job?.data?.serverContext || null,
        errorCode: "WORKER_CRASH",
        errorMessage: "Generation failed unexpectedly. Your credits have been refunded. Please try again.",
        error: err,
      });
    }
  }

  if (hasGenerationLifecycle && !alreadyCleaned) {
    const resolvedGenerationRepo = generationRepo !== undefined ? generationRepo : getGenerationRepo();
    const resolvedFailedOps = failedOpsService !== undefined ? failedOpsService : getFailedOpsService();

    await rollbackBillingAndFailGeneration({
      job,
      err,
      generationId,
      billingReferenceId,
      creditsHeld,
      userId: job?.data?.userId || null,
      workflowId: job?.data?.useCaseId || job?.data?.workflowId || null,
      generationRepo: resolvedGenerationRepo,
      failedOpsService: resolvedFailedOps,
      rollbackCredits,
      fallbackCode: "worker_crash",
      fallbackMessage: "Generation failed unexpectedly. Your credits have been refunded. Please try again.",
    });
  }
}

export default useCaseWorker;
