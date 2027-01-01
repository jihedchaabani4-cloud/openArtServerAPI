/**
 * @owns Flow run intake, start-time snapshot freezing, dual-layer idempotency deduplication, queue dispatch, and live-to-history status lookup.
 */
import { randomUUID } from "node:crypto";
import { createLogger, getCleanContext } from "#shared";
import { preloadSubflows, validatePreloadedSubflows } from "../schema/flowSubflowPreloader.js";
import {
  DEFAULT_RETRY_MAX_TRIES,
  DEFAULT_RETRY_WAIT_MS,
  MAX_RETRY_MAX_TRIES,
  MAX_RETRY_WAIT_MS,
  MIN_RETRY_MAX_TRIES,
} from "../schema/flowSchema.js";
import { FlowExecutor } from "../core/FlowExecutor.js";
import {
  FlowEngineError,
  FlowInfrastructureError,
  FlowNotFoundError,
  FlowValidationError,
  serializeFlowError,
} from "../errors.js";

const logger = createLogger("flow-engine");
const LIVE_STATUS_TTL_SECONDS = 3600;
const IDEMPOTENCY_TTL_SECONDS = 86_400;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}

function normalizeIdempotencyKey(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new FlowValidationError(
      `idempotencyKey must be a non-empty string up to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
      { code: "FLOW_INVALID_IDEMPOTENCY_KEY" }
    );
  }
  return raw;
}

function normalizeLiveToView(live) {
  const status = live.status;
  return {
    runId: live.runId,
    userId: live.userId,
    flowId: live.flowId ?? null,
    status,
    isTerminal: status === "completed" || status === "failed",
    currentNode: live.currentNode ?? null,
    totalCostCredits: 0,
    finalOutput: null,
    nodeSummaries: live.nodeSummaries && typeof live.nodeSummaries === "object" ? live.nodeSummaries : {},
    errorSummary: live.errorSummary ?? null,
    startedAt: live.startedAt ?? null,
    finishedAt: live.finishedAt ?? null,
    createdAt: live.createdAt ?? null,
  };
}

const NOOP_WRITE_ONLY_HISTORY = Object.freeze({
  startRun: async () => ({ persisted: false }),
  finishNode: async () => ({ persisted: false }),
  finishRun: async () => ({ persisted: false }),
});

export class FlowManagerService {
  constructor({
    registry,
    queue = null,
    activeRuns = null,
    runHistoryService,
    models = null,
    workspace = null,
    flowLoader = null,
    onCancelRun = null,
    clock = { now: () => Date.now() },
  }) {
    this._registry = registry;
    this._queue = queue;
    this._activeRuns = activeRuns;
    this._history = runHistoryService;
    this._models = models;
    this._workspace = workspace;
    this._flowLoader = flowLoader ?? null;
    this._onCancelRun = typeof onCancelRun === "function" ? onCancelRun : null;
    this._clock = clock;
  }

  async listNodeTypes({ includeSystem = false } = {}) {
    if (typeof includeSystem !== "boolean") {
      throw new FlowValidationError("includeSystem must be a boolean", {
        code: "FLOW_INVALID_INCLUDE_SYSTEM",
      });
    }

    const defs = includeSystem === true ? this._registry.list() : this._registry.listPublic();
    const catalogCache = new Map();

    const getModelOptionsForDomain = (domain) => {
      const cacheKey = `domain:${domain}`;
      if (catalogCache.has(cacheKey)) {
        return catalogCache.get(cacheKey);
      }
      let options = [];
      if (typeof this._models?.getCatalog === "function") {
        const entries = this._models.getCatalog({ domain, includeSystem: true }) || [];
        options = entries
          .filter((m) => (m.status || "active") === "active")
          .map((m) => ({
            value: m.id,
            label: m.displayName || m.id,
            ...(m.description ? { description: m.description } : {}),
          }));
      }
      catalogCache.set(cacheKey, options);
      return options;
    };

    const getModelOptionsForTasks = (tasks) => {
      const normalizedTasks = tasks.filter((t) => typeof t === "string" && t.length > 0);
      const cacheKey = `tasks:${[...normalizedTasks].sort().join(",")}`;
      if (catalogCache.has(cacheKey)) {
        return catalogCache.get(cacheKey);
      }
      let options = [];
      if (typeof this._models?.getCatalog === "function") {
        const taskSet = new Set(normalizedTasks);
        const entries = this._models.getCatalog({ includeSystem: true }) || [];
        options = entries
          .filter(
            (m) =>
              (m.status || "active") === "active" &&
              Array.isArray(m.tasks) &&
              m.tasks.some((t) => taskSet.has(t))
          )
          .map((m) => ({
            value: m.id,
            label: m.displayName || m.id,
            ...(m.description ? { description: m.description } : {}),
          }));
      }
      catalogCache.set(cacheKey, options);
      return options;
    };

    const getAllActiveModelOptions = () => {
      const cacheKey = "all";
      if (catalogCache.has(cacheKey)) {
        return catalogCache.get(cacheKey);
      }
      let options = [];
      if (typeof this._models?.getCatalog === "function") {
        const entries = this._models.getCatalog({ includeSystem: true }) || [];
        options = entries
          .filter((m) => (m.status || "active") === "active")
          .map((m) => ({
            value: m.id,
            label: m.displayName || m.id,
            domain: m.domain,
            ...(m.description ? { description: m.description } : {}),
          }));
      }
      catalogCache.set(cacheKey, options);
      return options;
    };

    return defs.map((def) => {
      const desc = structuredClone(def.description);
      if (Array.isArray(desc.properties)) {
        desc.properties = desc.properties.map((prop) => {
          if (prop?.type === "model_select") {
            if (Array.isArray(prop.modelTasks) && prop.modelTasks.length > 0) {
              return {
                ...prop,
                options: getModelOptionsForTasks(prop.modelTasks),
              };
            }
            if (typeof prop.modelDomain === "string" && prop.modelDomain) {
              return {
                ...prop,
                options: getModelOptionsForDomain(prop.modelDomain),
              };
            }
            return {
              ...prop,
              options: getAllActiveModelOptions(),
            };
          }
          return prop;
        });
      }
      const retryDefaults = desc.retry && typeof desc.retry === "object" ? desc.retry : {};
      desc.settings = [
        {
          key: "retryOnFail",
          type: "boolean",
          displayName: "Retry On Fail",
          default: retryDefaults.retryOnFail === true,
        },
        {
          key: "maxTries",
          type: "number",
          displayName: "Max. Tries",
          default: retryDefaults.maxTries ?? DEFAULT_RETRY_MAX_TRIES,
          min: MIN_RETRY_MAX_TRIES,
          max: MAX_RETRY_MAX_TRIES,
        },
        {
          key: "waitBetweenTries",
          type: "number",
          displayName: "Wait Between Tries (ms)",
          default: retryDefaults.waitBetweenTries ?? DEFAULT_RETRY_WAIT_MS,
          min: 0,
          max: MAX_RETRY_WAIT_MS,
        },
        {
          key: "onError",
          type: "options",
          displayName: "On Error",
          default: "stopWorkflow",
          options: [
            { value: "stopWorkflow", label: "Stop Workflow" },
            { value: "continueRegularOutput", label: "Continue (using regular output)" },
            { value: "continueErrorOutput", label: "Continue (using error output)" },
          ],
        },
        { key: "alwaysOutputData", type: "boolean", displayName: "Always Output Data", default: false },
        { key: "executeOnce", type: "boolean", displayName: "Execute Once", default: false },
        { key: "disabled", type: "boolean", displayName: "Disabled", default: false },
      ];
      return desc;
    });
  }

  async _resolveRootFlow({ flow, flowId, userId, allowSystemNodes }) {
    if (flow !== undefined && flow !== null) {
      return {
        resolvedFlow: flow,
        effectiveAllowSystemNodes: allowSystemNodes === true,
      };
    }

    if (!flowId) {
      return {
        resolvedFlow: flow,
        effectiveAllowSystemNodes: allowSystemNodes === true,
      };
    }

    if (typeof this._flowLoader !== "function") {
      throw new FlowInfrastructureError(
        `Cannot load saved flow "${flowId}": flowLoader is not configured`,
        {
          code: "FLOW_LOADER_UNAVAILABLE",
          kind: "permanent",
          statusCode: 500,
          context: { flowId },
        }
      );
    }

    let loaded;
    try {
      loaded = await this._flowLoader({ flowId, userId: userId ?? null });
    } catch (err) {
      if (err instanceof FlowEngineError) {
        throw err;
      }
      throw new FlowInfrastructureError(`Failed to load saved flow "${flowId}"`, {
        code: "FLOW_LOADER_FAILED",
        kind: "transient",
        statusCode: 503,
        context: { flowId },
        cause: err,
      });
    }

    if (loaded === null || loaded === undefined) {
      throw new FlowNotFoundError(`Flow "${flowId}" was not found`, {
        code: "FLOW_NOT_FOUND",
        context: { flowId },
      });
    }

    if (
      typeof loaded !== "object" ||
      Array.isArray(loaded) ||
      !loaded.flow ||
      typeof loaded.flow !== "object" ||
      Array.isArray(loaded.flow) ||
      (loaded.trust !== "user" && loaded.trust !== "platform")
    ) {
      throw new FlowInfrastructureError(
        `flowLoader returned an invalid result for flow "${flowId}"`,
        {
          code: "FLOW_LOADER_INVALID_RESULT",
          kind: "permanent",
          statusCode: 500,
          context: { flowId },
        }
      );
    }

    return {
      resolvedFlow: loaded.flow,
      effectiveAllowSystemNodes: allowSystemNodes === true || loaded.trust === "platform",
    };
  }

  async validateFlow({ flow, userId = null, flowId = null, allowSystemNodes = false } = {}) {
    const resolvedUserId = typeof userId === "string" && userId.trim() ? userId.trim() : null;
    const normalizedFlowId = typeof flowId === "string" && flowId.trim() ? flowId.trim() : null;
    const { resolvedFlow, effectiveAllowSystemNodes } = await this._resolveRootFlow({
      flow,
      flowId: normalizedFlowId,
      userId: resolvedUserId,
      allowSystemNodes,
    });
    const bundle = await preloadSubflows(resolvedFlow, {
      registry: this._registry,
      flowLoader: this._flowLoader,
      userId: resolvedUserId,
      rootFlowId: normalizedFlowId,
      allowSystemNodes: effectiveAllowSystemNodes,
    });
    return {
      valid: true,
      nodeOrder: bundle.executionOrder,
      nodeCount: bundle.executionOrder.length,
      terminalNodeIds: bundle.terminalNodeIds,
    };
  }

  async runFlow({
    flow,
    input = {},
    userId = null,
    runId = null,
    flowId = null,
    idempotencyKey = null,
    allowSystemNodes = false,
    recordHistory = false,
    onNodeStart = null,
    signal = null,
    preloadedSubflows = null,
  } = {}) {
    if (userId !== null && userId !== undefined && (typeof userId !== "string" || !userId.trim())) {
      throw new FlowValidationError("userId must be a non-empty string", { code: "FLOW_INVALID_USER_ID" });
    }
    if (runId !== null && runId !== undefined && (typeof runId !== "string" || !runId.trim())) {
      throw new FlowValidationError("runId must be a non-empty string", { code: "FLOW_INVALID_RUN_ID" });
    }
    if (input !== null && (typeof input !== "object" || Array.isArray(input))) {
      throw new FlowValidationError("input must be a plain JSON object", { code: "FLOW_INVALID_INPUT" });
    }
    if (typeof recordHistory !== "boolean") {
      throw new FlowValidationError("recordHistory must be a boolean", { code: "FLOW_INVALID_RECORD_HISTORY" });
    }
    if (onNodeStart !== null && onNodeStart !== undefined && typeof onNodeStart !== "function") {
      throw new FlowValidationError("onNodeStart must be a function", { code: "FLOW_INVALID_HOOK" });
    }
    const resolvedUserId = typeof userId === "string" ? userId.trim() : null;
    if (recordHistory === true && !resolvedUserId) {
      throw new FlowValidationError("userId must be a non-empty string when recordHistory is true", {
        code: "FLOW_INVALID_USER_ID",
      });
    }
    const normalizedIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);
    const normalizedFlowId = typeof flowId === "string" && flowId.trim() ? flowId.trim() : null;

    const { resolvedFlow, effectiveAllowSystemNodes } =
      preloadedSubflows !== null && preloadedSubflows !== undefined
        ? { resolvedFlow: flow, effectiveAllowSystemNodes: allowSystemNodes === true }
        : await this._resolveRootFlow({
            flow,
            flowId: normalizedFlowId,
            userId: resolvedUserId,
            allowSystemNodes,
          });

    const bundle =
      preloadedSubflows !== null && preloadedSubflows !== undefined
        ? validatePreloadedSubflows(resolvedFlow, preloadedSubflows, {
            registry: this._registry,
            rootFlowId: normalizedFlowId,
            allowSystemNodes: effectiveAllowSystemNodes,
          })
        : await preloadSubflows(resolvedFlow, {
            registry: this._registry,
            flowLoader: this._flowLoader,
            userId: resolvedUserId,
            rootFlowId: normalizedFlowId,
            allowSystemNodes: effectiveAllowSystemNodes,
          });

    if (recordHistory === true) {
      this._history.assertConfigured();
    }

    const resolvedRunId = typeof runId === "string" ? runId.trim() : randomUUID();
    const createdAt = new Date(this._clock.now()).toISOString();
    const frozenSnapshot = deepFreeze(structuredClone(bundle.rootFlow));
    const frozenPreloadedSubflows = bundle.preloadedSubflows
      ? deepFreeze(structuredClone(bundle.preloadedSubflows))
      : null;
    const frozenInput = deepFreeze(structuredClone(input ?? {}));

    const historyPort = recordHistory === true ? this._history.asWriteOnlyPort() : NOOP_WRITE_ONLY_HISTORY;

    const executor = new FlowExecutor({
      registry: this._registry,
      models: this._models,
      workspace: this._workspace,
      clock: this._clock,
      history: historyPort,
      onNodeStart: onNodeStart ?? null,
    });

    const result = await executor.execute({
      runId: resolvedRunId,
      userId: resolvedUserId,
      flowId: flowId ?? null,
      snapshot: frozenSnapshot,
      preloadedSubflows: frozenPreloadedSubflows,
      input: frozenInput,
      allowSystemNodes: effectiveAllowSystemNodes,
      idempotencyKey: normalizedIdempotencyKey,
      signal,
    });

    return {
      runId: resolvedRunId,
      userId: resolvedUserId,
      flowId: flowId ?? null,
      status: result.status,
      isTerminal: true,
      currentNode: null,
      totalCostCredits: result.totalCostCredits,
      finalOutput: result.finalOutput,
      nodeSummaries: result.nodeSummaries,
      errorSummary: result.errorSummary,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      createdAt,
      historyPersisted: Boolean(result.historyPersisted),
    };
  }

  _requirePortsForStart() {
    if (!this._queue) {
      throw new FlowInfrastructureError("Flow queue port is not configured", {
        code: "FLOW_QUEUE_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
      });
    }
    if (!this._activeRuns) {
      throw new FlowInfrastructureError("Flow activeRuns store port is not configured", {
        code: "FLOW_ACTIVE_RUNS_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
      });
    }
    this._history.assertConfigured();
  }

  async _deleteLiveStatusBestEffort(runId, userId) {
    try {
      await this._activeRuns.deleteLiveStatus(runId);
    } catch (cleanupErr) {
      logger.warn({ runId, userId, err: cleanupErr }, "FLOW_LIVE_STATUS_COMPENSATION_DELETE_FAILED");
    }
  }

  async _releaseIdempotencyBestEffort(userId, idempotencyKey) {
    try {
      await this._activeRuns.releaseIdempotency(userId, idempotencyKey);
    } catch (cleanupErr) {
      logger.warn({ userId, err: cleanupErr }, "FLOW_IDEMPOTENCY_COMPENSATION_RELEASE_FAILED");
    }
  }

  async _rebindIdempotencyBestEffort(userId, idempotencyKey, existingRunId) {
    try {
      if (typeof this._activeRuns.setIdempotency === "function") {
        await this._activeRuns.setIdempotency(userId, idempotencyKey, existingRunId, IDEMPOTENCY_TTL_SECONDS);
        return;
      }
      await this._activeRuns.releaseIdempotency(userId, idempotencyKey);
      await this._activeRuns.claimIdempotency(userId, idempotencyKey, existingRunId, IDEMPOTENCY_TTL_SECONDS);
    } catch (err) {
      logger.warn({ userId, runId: existingRunId, err }, "FLOW_IDEMPOTENCY_REBIND_FAILED");
    }
  }

  async _resolveExistingRunStatus(userId, existingRunId) {
    let live = null;
    try {
      live = await this._activeRuns.getLiveStatus(existingRunId);
    } catch (err) {
      logger.warn({ runId: existingRunId, userId, err }, "FLOW_IDEMPOTENCY_LIVE_STATUS_READ_FAILED");
    }

    if (live && live.userId === userId) {
      if (live.status === "pending" || live.status === "running") {
        return live.status;
      }
      try {
        const historical = await this._history.getRun({ userId, runId: existingRunId });
        return historical.isTerminal === true ? historical.status : live.status;
      } catch {
        return live.status;
      }
    }

    try {
      const historical = await this._history.getRun({ userId, runId: existingRunId });
      return historical.status;
    } catch (err) {
      // Concurrent caller won Redis claim microseconds ago and has not yet written live/history state.
      if (err instanceof FlowNotFoundError) {
        return "pending";
      }
      logger.warn({ runId: existingRunId, userId, err }, "FLOW_IDEMPOTENCY_HISTORY_STATUS_READ_FAILED");
      return "pending";
    }
  }

  async addJob({ userId, flow, flowId = null, input = {}, idempotencyKey = null, allowSystemNodes = false } = {}) {
    if (typeof userId !== "string" || !userId.trim()) {
      throw new FlowValidationError("userId must be a non-empty string", { code: "FLOW_INVALID_USER_ID" });
    }
    if (input !== null && (typeof input !== "object" || Array.isArray(input))) {
      throw new FlowValidationError("input must be a plain JSON object", { code: "FLOW_INVALID_INPUT" });
    }
    const normalizedIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);
    const normalizedFlowId = typeof flowId === "string" && flowId.trim() ? flowId.trim() : null;

    this._requirePortsForStart();

    const { resolvedFlow, effectiveAllowSystemNodes } = await this._resolveRootFlow({
      flow,
      flowId: normalizedFlowId,
      userId: userId.trim(),
      allowSystemNodes,
    });

    const bundle = await preloadSubflows(resolvedFlow, {
      registry: this._registry,
      flowLoader: this._flowLoader,
      userId: userId.trim(),
      rootFlowId: normalizedFlowId,
      allowSystemNodes: effectiveAllowSystemNodes,
    });

    const runId = randomUUID();
    const nowIso = new Date(this._clock.now()).toISOString();
    const frozenSnapshot = deepFreeze(structuredClone(bundle.rootFlow));
    const frozenPreloadedSubflows = bundle.preloadedSubflows
      ? deepFreeze(structuredClone(bundle.preloadedSubflows))
      : null;
    const frozenInput = deepFreeze(structuredClone(input ?? {}));

    let claimedIdempotency = false;
    if (normalizedIdempotencyKey !== null) {
      // 1. Fast path: check Redis idempotency key before touching Postgres or claiming a speculative runId.
      if (typeof this._activeRuns.getIdempotency === "function") {
        let existingRedisRunId = null;
        try {
          existingRedisRunId = await this._activeRuns.getIdempotency(userId, normalizedIdempotencyKey);
        } catch (err) {
          logger.warn({ runId, userId, err }, "FLOW_IDEMPOTENCY_GET_FAILED");
        }
        if (existingRedisRunId) {
          const existingStatus = await this._resolveExistingRunStatus(userId, existingRedisRunId);
          return { runId: existingRedisRunId, status: existingStatus, queued: false, deduplicated: true };
        }
      }

      // 2. Durable layer check BEFORE SET NX: catches post-TTL replays without ever publishing a phantom runId in Redis.
      let existingHistory = null;
      try {
        existingHistory = await this._history.findByIdempotencyKey({
          userId,
          idempotencyKey: normalizedIdempotencyKey,
        });
      } catch (err) {
        logger.warn({ runId, userId, err }, "FLOW_HISTORY_IDEMPOTENCY_LOOKUP_FAILED");
      }

      if (existingHistory) {
        await this._rebindIdempotencyBestEffort(userId, normalizedIdempotencyKey, existingHistory.runId);
        return {
          runId: existingHistory.runId,
          status: existingHistory.status,
          queued: false,
          deduplicated: true,
        };
      }

      // 3. Atomic SET NX EX claim for brand-new keys.
      let claim;
      try {
        claim = await this._activeRuns.claimIdempotency(
          userId,
          normalizedIdempotencyKey,
          runId,
          IDEMPOTENCY_TTL_SECONDS
        );
      } catch (err) {
        logger.error({ runId, userId, err }, "FLOW_IDEMPOTENCY_CLAIM_FAILED");
        throw new FlowInfrastructureError("Failed to claim flow run idempotency key", {
          code: "FLOW_IDEMPOTENCY_CLAIM_FAILED",
          kind: "transient",
          statusCode: 503,
          cause: err,
        });
      }

      if (claim?.claimed !== true) {
        const existingRunId = claim?.existingRunId || null;
        if (!existingRunId) {
          let fallbackHistory = null;
          try {
            fallbackHistory = await this._history.findByIdempotencyKey({
              userId,
              idempotencyKey: normalizedIdempotencyKey,
            });
          } catch (err) {
            logger.warn({ runId, userId, err }, "FLOW_IDEMPOTENCY_FALLBACK_LOOKUP_FAILED");
          }

          if (fallbackHistory) {
            await this._rebindIdempotencyBestEffort(userId, normalizedIdempotencyKey, fallbackHistory.runId);
            return {
              runId: fallbackHistory.runId,
              status: fallbackHistory.status,
              queued: false,
              deduplicated: true,
            };
          }

          throw new FlowInfrastructureError("Idempotency race conflict could not be resolved", {
            code: "FLOW_IDEMPOTENCY_RACE_UNRESOLVED",
            kind: "transient",
            statusCode: 503,
          });
        }

        const existingStatus = await this._resolveExistingRunStatus(userId, existingRunId);
        return { runId: existingRunId, status: existingStatus, queued: false, deduplicated: true };
      }
      claimedIdempotency = true;
    }

    try {
      await this._activeRuns.setLiveStatus(
        runId,
        {
          runId,
          userId,
          flowId: normalizedFlowId,
          status: "pending",
          currentNode: null,
          startedAt: null,
          finishedAt: null,
          createdAt: nowIso,
          errorSummary: null,
        },
        LIVE_STATUS_TTL_SECONDS
      );
    } catch (err) {
      if (claimedIdempotency) {
        await this._releaseIdempotencyBestEffort(userId, normalizedIdempotencyKey);
      }
      logger.error({ runId, userId, err }, "FLOW_LIVE_STATUS_WRITE_FAILED");
      throw new FlowInfrastructureError("Failed to write live flow run status", {
        code: "FLOW_LIVE_STATUS_WRITE_FAILED",
        kind: "transient",
        statusCode: 503,
        cause: err,
      });
    }

    const createRes = await this._history.startRun({
      runId,
      userId,
      flowId: normalizedFlowId,
      idempotencyKey: normalizedIdempotencyKey,
      status: "pending",
      createdAt: nowIso,
    });

    if (createRes?.duplicate === true && normalizedIdempotencyKey !== null) {
      await this._deleteLiveStatusBestEffort(runId, userId);

      const existing = await this._history.findByIdempotencyKey({
        userId,
        idempotencyKey: normalizedIdempotencyKey,
      });
      if (existing) {
        await this._rebindIdempotencyBestEffort(userId, normalizedIdempotencyKey, existing.runId);
        return {
          runId: existing.runId,
          status: existing.status,
          queued: false,
          deduplicated: true,
        };
      }

      if (claimedIdempotency) {
        await this._releaseIdempotencyBestEffort(userId, normalizedIdempotencyKey);
      }

      throw new FlowInfrastructureError("Idempotency race conflict could not be resolved", {
        code: "FLOW_IDEMPOTENCY_RACE_UNRESOLVED",
        kind: "transient",
        statusCode: 503,
      });
    }

    try {
      await this._queue.enqueue({
        runId,
        userId,
        flowId: normalizedFlowId,
        snapshot: frozenSnapshot,
        ...(frozenPreloadedSubflows ? { preloadedSubflows: frozenPreloadedSubflows } : {}),
        input: frozenInput,
        allowSystemNodes: effectiveAllowSystemNodes,
        idempotencyKey: normalizedIdempotencyKey,
        enqueuedAt: nowIso,
        traceContext: getCleanContext(),
      });
    } catch (err) {
      // Compensate immediately so retrying with the same idempotencyKey succeeds cleanly.
      if (claimedIdempotency) {
        await this._releaseIdempotencyBestEffort(userId, normalizedIdempotencyKey);
      }
      await this._deleteLiveStatusBestEffort(runId, userId);

      const enqueueErr = new FlowInfrastructureError("Failed to enqueue flow run", {
        code: "FLOW_ENQUEUE_FAILED",
        kind: "transient",
        statusCode: 503,
        cause: err,
      });

      await this._history.markPendingFailedBestEffort({
        runId,
        errorSummary: serializeFlowError(enqueueErr),
        finishedAt: new Date(this._clock.now()).toISOString(),
        clearIdempotencyKey: true,
      });

      logger.error({ runId, userId, err }, "FLOW_RUN_ENQUEUE_FAILED");
      throw enqueueErr;
    }

    logger.info({ runId, userId }, "FLOW_RUN_ENQUEUED");
    return { runId, status: "pending", queued: true, deduplicated: false };
  }

  async getStatus({ userId, runId } = {}) {
    if (typeof userId !== "string" || !userId.trim()) {
      throw new FlowValidationError("userId must be a non-empty string", { code: "FLOW_INVALID_USER_ID" });
    }
    if (typeof runId !== "string" || !runId.trim()) {
      throw new FlowValidationError("runId must be a non-empty string", { code: "FLOW_INVALID_RUN_ID" });
    }
    if (!this._activeRuns) {
      throw new FlowInfrastructureError("Flow activeRuns store port is not configured", {
        code: "FLOW_ACTIVE_RUNS_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
      });
    }

    let live = null;
    try {
      live = await this._activeRuns.getLiveStatus(runId);
    } catch (err) {
      logger.warn({ runId, userId, err }, "FLOW_ACTIVE_RUNS_READ_FAILED_FALLBACK_HISTORY");
    }

    if (live) {
      if (live.userId !== userId) {
        throw new FlowNotFoundError(`Flow run "${runId}" not found`, { context: { runId } });
      }
      if (live.status === "completed" || live.status === "failed") {
        // Terminal Redis record exists only when DB finishRun failed transiently; prefer durable terminal history first.
        try {
          const historical = await this._history.getRun({ userId, runId });
          if (historical.isTerminal === true) {
            return historical;
          }
          // DB row is still non-terminal because finishRun failed; degrade to Redis terminal status
          // while preserving any sanitized nodeSummaries from DB or Redis fallback.
          const liveView = normalizeLiveToView(live);
          const dbSummaries = historical.nodeSummaries ?? {};
          return {
            ...liveView,
            nodeSummaries:
              Object.keys(dbSummaries).length > 0 ? dbSummaries : liveView.nodeSummaries,
          };
        } catch (err) {
          if (err instanceof FlowNotFoundError) {
            return normalizeLiveToView(live);
          }
          logger.warn({ runId, userId, err }, "FLOW_HISTORY_FALLBACK_TO_LIVE_TERMINAL");
          return normalizeLiveToView(live);
        }
      }
      return normalizeLiveToView(live);
    }

    return this._history.getRun({ userId, runId });
  }

  async cancelRun({ userId, runId } = {}) {
    if (typeof userId !== "string" || !userId.trim()) {
      throw new FlowValidationError("userId must be a non-empty string", { code: "FLOW_INVALID_USER_ID" });
    }
    if (typeof runId !== "string" || !runId.trim()) {
      throw new FlowValidationError("runId must be a non-empty string", { code: "FLOW_INVALID_RUN_ID" });
    }
    if (!this._activeRuns) {
      throw new FlowInfrastructureError("Flow activeRuns store port is not configured", {
        code: "FLOW_ACTIVE_RUNS_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
      });
    }

    const normalizedUserId = userId.trim();
    const normalizedRunId = runId.trim();
    let currentStatus = null;
    let live = null;

    try {
      live = await this._activeRuns.getLiveStatus(normalizedRunId);
    } catch (err) {
      logger.warn({ runId: normalizedRunId, userId: normalizedUserId, err }, "FLOW_CANCEL_LIVE_READ_FAILED");
    }

    if (live) {
      if (live.userId !== normalizedUserId) {
        throw new FlowNotFoundError(`Flow run "${normalizedRunId}" not found`, {
          context: { runId: normalizedRunId },
        });
      }
      if (live.status === "completed" || live.status === "failed") {
        return {
          runId: normalizedRunId,
          status: live.status,
          cancelled: false,
          alreadyTerminal: true,
        };
      }
      currentStatus = live.status;
    } else {
      const historical = await this._history.getRun({
        userId: normalizedUserId,
        runId: normalizedRunId,
      });
      if (historical.isTerminal === true) {
        return {
          runId: normalizedRunId,
          status: historical.status,
          cancelled: false,
          alreadyTerminal: true,
        };
      }
      currentStatus = historical.status;
    }

    if (typeof this._activeRuns.requestCancel === "function") {
      try {
        await this._activeRuns.requestCancel(normalizedRunId, LIVE_STATUS_TTL_SECONDS);
      } catch (err) {
        logger.error({ runId: normalizedRunId, userId: normalizedUserId, err }, "FLOW_CANCEL_WRITE_FAILED");
        throw new FlowInfrastructureError("Failed to record flow run cancellation request", {
          code: "FLOW_CANCEL_WRITE_FAILED",
          kind: "transient",
          statusCode: 503,
          cause: err,
        });
      }
    }

    if (this._onCancelRun) {
      try {
        this._onCancelRun(normalizedRunId);
      } catch (err) {
        logger.warn({ runId: normalizedRunId, userId: normalizedUserId, err }, "FLOW_LOCAL_ABORT_FAILED");
      }
    }

    logger.info({ runId: normalizedRunId, userId: normalizedUserId, status: currentStatus }, "FLOW_RUN_CANCEL_REQUESTED");
    return {
      runId: normalizedRunId,
      status: currentStatus,
      cancelled: true,
      alreadyTerminal: false,
    };
  }

  async getRun(args = {}) {
    return this._history.getRun(args);
  }

  async listRuns(args = {}) {
    return this._history.listRuns(args);
  }

  async deleteOldRuns(args = {}) {
    return this._history.deleteOldRuns(args);
  }
}
