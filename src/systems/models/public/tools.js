/**
 * System 2: Models Management — Public Tools Gateway (#models/tools)
 *
 * Pure Black-Box interface for model catalog, schema validation, manifest credit
 * estimation, and model execution. Zero DB, zero Redis, zero provider leaks.
 */

import {
  initRegistry,
  getModel,
  reloadRegistry as reloadRegistryInternal,
} from "../internal/registry/modelRegistry.js";
import {
  validateCanonicalInput,
} from "../internal/schema/schemaValidator.js";
import {
  getModelConfig as getInternalModelConfig,
  invalidateModelConfigCache,
} from "../internal/services/catalogPresentation.js";
import {
  buildModelSchemaDto,
  calculateCost as calculateCostInternal,
  getCatalog,
} from "../internal/services/catalogQueries.js";
import { run as runInternal } from "../internal/execution/modelRunner.js";
import { createLogger, envConfig } from "#shared";

import {
  ModelsError,
  ModelsValidationError,
  ModelsNotFoundError,
  ModelsConfigurationError,
  ModelsProviderError,
  ProviderTransientError,
  ValidationError,
} from "../internal/errors.js";

const ALLOWED_INTERNAL_REASONS = Object.freeze([
  "internal-platform-llm",
  "internal-platform-moderation",
  "internal-prompt-optimization",
  "internal-system-test",
]);

class BillingContextMissingError extends Error {
  constructor(
    message = "runModel: userId is required for charged operations unless authorized with an approved internal platform reason."
  ) {
    super(message);
    this.name = "BillingContextMissingError";
    this.code = "BILLING_CONTEXT_MISSING";
    this.category = "SERVER_FAULT";
    this.statusCode = 500;
    this.retryable = false;
  }
}

function parseJsonResponse(rawText = "") {
  if (!rawText || typeof rawText !== "string") return null;
  try {
    let cleaned = rawText
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      cleaned = cleaned.slice(firstBrace, lastBrace + 1);
    }
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

async function runWithOptionalTimeout(promiseFactory, timeoutMs, modelId, abortController = null) {
  if (!(typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0)) {
    return await promiseFactory();
  }
  let timer = null;
  const workPromise = Promise.resolve().then(promiseFactory);
  workPromise.catch(() => {});

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      abortController?.abort();
      const err = new ProviderTransientError(
        `Model request for "${modelId}" timed out after ${timeoutMs}ms`
      );
      err.code = "PROVIDER_TIMEOUT";
      err.statusCode = 504;
      err.retryable = true;
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const modelsLogger = createLogger("models");

// Eagerly initialize the manifest registry on module load
try {
  initRegistry();
} catch (err) {
  modelsLogger.error({ error: err.message }, `Registry boot initialization error: ${err.message}`);
}

function sanitizeExecutionResult(res) {
  if (!res || typeof res !== "object") return res;
  const cleanData =
    res.data && typeof res.data === "object"
      ? {
          images: Array.isArray(res.data.images) ? res.data.images : [],
          ...(Array.isArray(res.data.videos) ? { videos: res.data.videos } : {}),
          ...(res.data.url ? { url: res.data.url } : {}),
          text: res.data.text ?? null,
          content: res.data.content ?? null,
        }
      : null;

  const cleanMetadata = res.metadata
    ? {
        generationId: res.metadata.generationId ?? null,
        modelId: res.metadata.modelId ?? null,
        operation: res.metadata.operation ?? "execution",
        creditsCharged: res.metadata.creditsCharged ?? 0,
        durationMs: res.metadata.durationMs ?? 0,
      }
    : {};

  return {
    status: res.status || "success",
    data: cleanData,
    content: res.content || "",
    text: res.text || "",
    images: Array.isArray(res.images) ? res.images : [],
    videos: Array.isArray(res.videos) ? res.videos : [],
    metadata: cleanMetadata,
  };
}

function sanitizeRunnerOptions(options = {}) {
  const safe = { ...options };
  // Never allow callers to inject raw DB clients into Models
  delete safe.dbClient;
  if (!envConfig.isTest) {
    delete safe._testBinding;
    delete safe._testBindingId;
    delete safe.sdkRunner;
    delete safe.sdkClient;
    delete safe.runtimeExecutor;
  }
  return safe;
}

// ── Inter-System Tools Functions (System 2 Black-Box Interface) ────────────────

/**
 * Returns the configuration for a single model (if modelId string provided)
 * or the full catalog presentation configuration dictionary.
 *
 * @param {string|object} [modelIdOrOptions]
 * @returns {object} Model config or { models: [...] }
 */
export function getModelConfig(modelIdOrOptions = {}) {
  if (typeof modelIdOrOptions === "string") {
    const config = getInternalModelConfig();
    let found = config.models.find(
      (m) => m.key === modelIdOrOptions || m.modelFamily === modelIdOrOptions || m.id === modelIdOrOptions
    );
    if (!found) {
      let resolved = null;
      try {
        resolved = getModel(modelIdOrOptions);
      } catch {
        resolved = null;
      }
      if (resolved?.id) {
        found = config.models.find(
          (m) => m.key === resolved.id || m.modelFamily === resolved.id || m.id === resolved.id
        );
      }
    }
    if (!found) {
      throw new ModelsNotFoundError(`Model "${modelIdOrOptions}" not found in catalog configuration`, {
        modelFamily: modelIdOrOptions,
      });
    }
    return { id: found.id || found.key, ...found };
  }
  return getInternalModelConfig(modelIdOrOptions);
}

/**
 * Returns canonical model parameter schema and metadata.
 *
 * @param {string|object} modelOrFamily
 * @returns {object}
 */
export function getModelSchema(modelOrFamily) {
  const model = typeof modelOrFamily === "string" ? getModel(modelOrFamily) : modelOrFamily;
  return buildModelSchemaDto(model);
}

const INACTIVE_MODEL_STATUSES = new Set(["maintenance", "deprecated", "disabled"]);

/**
 * Validates and sanitizes raw input against model's canonical schema, rules, and eligibility options.
 *
 * @param {string} modelId
 * @param {object} [params={}]
 * @param {object} [options={}]
 * @param {boolean} [options.allowSystemOnly]
 * @param {boolean} [options.allowInactive]
 * @param {string[]} [options.allowedTasks]
 * @param {string[]} [options.allowedDomains]
 * @returns {object} Clean sanitized input DTO
 */
export function validateModelInputs(modelId, params = {}, options = {}) {
  const model = getModel(modelId);
  const opts = options && typeof options === "object" ? options : {};

  if (opts.allowSystemOnly === false && (model.systemOnly || model.visibility === "internal")) {
    throw new ModelsNotFoundError(`Model "${modelId}" not found`, { modelFamily: modelId });
  }

  const modelStatus = model.status || "active";
  if (opts.allowInactive === false && INACTIVE_MODEL_STATUSES.has(modelStatus)) {
    const replacementHint = model.replacedBy ? ` Use "${model.replacedBy}" instead.` : "";
    const maintenanceHint =
      modelStatus === "maintenance" && model.maintenanceMessage ? ` ${model.maintenanceMessage}` : "";
    throw new ModelsValidationError(
      `Model "${model.id}" is currently ${modelStatus} and unavailable.${replacementHint}${maintenanceHint}`,
      {
        field: "model",
        context: {
          modelId: model.id,
          status: modelStatus,
          ...(model.replacedBy ? { replacedBy: model.replacedBy } : {}),
        },
      }
    );
  }

  if (Array.isArray(opts.allowedTasks) && opts.allowedTasks.length > 0) {
    const modelTasks = Array.isArray(model.tasks) ? model.tasks : [];
    if (!modelTasks.some((task) => opts.allowedTasks.includes(task))) {
      const err = new ModelsValidationError(
        `Model "${model.id}" is not eligible for task(s): ${opts.allowedTasks.join(", ")}.`,
        {
          field: "model",
          context: {
            modelId: model.id,
            modelTasks,
            allowedTasks: opts.allowedTasks,
          },
        }
      );
      err.code = "MODEL_TASK_MISMATCH";
      throw err;
    }
  }

  if (Array.isArray(opts.allowedDomains) && opts.allowedDomains.length > 0) {
    if (!opts.allowedDomains.includes(model.domain)) {
      const err = new ModelsValidationError(
        `Model "${model.id}" (domain "${model.domain}") is not eligible for domain(s): ${opts.allowedDomains.join(", ")}.`,
        {
          field: "model",
          context: {
            modelId: model.id,
            domain: model.domain,
            allowedDomains: opts.allowedDomains,
          },
        }
      );
      err.code = "MODEL_DOMAIN_MISMATCH";
      throw err;
    }
  }

  const modelContract = getModelSchema(model);
  return validateCanonicalInput(
    { parameters: modelContract.parameters, rules: model.rules || [] },
    params
  );
}

/**
 * Calculates retail credit cost for a model without leaking provider/binding internals.
 *
 * @param {string} modelFamily
 * @param {object} [cleanInput={}]
 * @param {object} [options={}]
 * @returns {number|object}
 */
export function calculateCost(modelFamily, cleanInput = {}, options = {}) {
  const safeOptions = sanitizeRunnerOptions(options);
  const res = calculateCostInternal(modelFamily, cleanInput, safeOptions);
  if (res && typeof res === "object") {
    return {
      credits: res.credits,
      modelId: res.planDetails?.modelId || modelFamily,
      configVersion: res.planDetails?.configVersion || "1.0.0",
    };
  }
  return res;
}

/**
 * Unified Model Execution Gateway — runs ANY registered model (LLM, Vision, Image, Video)
 * through the declarative Model-First runner and returns a clean sanitized DTO.
 *
 * Replaces legacy `executeLLM` and `executeGeneration` with a single model-first entry point.
 *
 * @param {object} input
 * @returns {Promise<object>} Clean unified model execution output DTO
 */
export async function runModel({
  modelId,
  params = {},
  prompt = undefined,
  systemPrompt = undefined,
  systemInstruction = undefined,
  images = undefined,
  maxTokens = undefined,
  temperature = undefined,
  jsonMode = false,
  references = undefined,
  userId = null,
  timeoutMs = null,
  ...options
} = {}) {
  const startTime = Date.now();

  if (typeof modelId !== "string" || !modelId.trim()) {
    throw new ModelsValidationError("modelId is required for runModel");
  }

  const safeOptions = sanitizeRunnerOptions(options);

  // Extract optional maxTokens from top-level, params, or nested options without mutating caller objects
  let resolvedMaxTokens = maxTokens;
  if (safeOptions.options && typeof safeOptions.options === "object" && !Array.isArray(safeOptions.options)) {
    const { maxTokens: nestedMaxTokens, ...restNestedOptions } = safeOptions.options;
    if (resolvedMaxTokens === undefined && nestedMaxTokens !== undefined) {
      resolvedMaxTokens = nestedMaxTokens;
    }
    if (Object.keys(restNestedOptions).length > 0) {
      safeOptions.options = restNestedOptions;
    } else {
      delete safeOptions.options;
    }
  }
  const rawMaxTokens =
    resolvedMaxTokens !== undefined
      ? resolvedMaxTokens
      : params?.max_tokens !== undefined
        ? params.max_tokens
        : undefined;

  if (
    rawMaxTokens !== undefined &&
    rawMaxTokens !== null &&
    (typeof rawMaxTokens !== "number" || !Number.isInteger(rawMaxTokens) || rawMaxTokens <= 0)
  ) {
    throw new ValidationError('Parameter "max_tokens" must be a positive integer', {
      field: "max_tokens",
    });
  }

  // Enforce billing identity & neutralize caller-supplied noCharge/internal tampering
  const resolvedUserId = userId || safeOptions.userId || null;
  const isInternal = Boolean(safeOptions.internal || safeOptions.isInternal);
  const internalReason = safeOptions.reason || null;

  if (!resolvedUserId) {
    if (!isInternal || !ALLOWED_INTERNAL_REASONS.includes(internalReason)) {
      throw new BillingContextMissingError();
    }
  }

  const {
    noCharge: _ignoredNoCharge,
    internal: _ignoredInternal,
    isInternal: _ignoredIsInternal,
    reason: _ignoredReason,
    maxTokens: _ignoredMaxTokens,
    ...cleanRunnerOptions
  } = safeOptions;

  const rawTimeoutMs = timeoutMs ?? cleanRunnerOptions.timeoutMs ?? null;
  const resolvedTimeoutMs =
    typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? rawTimeoutMs
      : null;

  const semanticParams = { ...(params && typeof params === "object" ? params : {}) };
  if (prompt !== undefined && semanticParams.prompt === undefined) {
    semanticParams.prompt = prompt;
  }
  const resolvedSystemPrompt = systemPrompt !== undefined ? systemPrompt : systemInstruction;
  if (
    typeof resolvedSystemPrompt === "string" &&
    resolvedSystemPrompt.length > 0 &&
    semanticParams.system_prompt === undefined
  ) {
    semanticParams.system_prompt = resolvedSystemPrompt;
  }
  if (Array.isArray(images) && images.length > 0 && semanticParams.images === undefined) {
    semanticParams.images = images;
  }
  if (Array.isArray(references) && references.length > 0 && semanticParams.references === undefined) {
    semanticParams.references = references;
  }
  if (temperature !== undefined && semanticParams.temperature === undefined) {
    semanticParams.temperature = temperature;
  }
  if (rawMaxTokens !== undefined && rawMaxTokens !== null) {
    semanticParams.max_tokens = rawMaxTokens;
  } else if (semanticParams.max_tokens === null || semanticParams.max_tokens === undefined) {
    delete semanticParams.max_tokens;
  }

  const model = getModel(modelId);
  modelsLogger.debug(
    {
      modelFamily: modelId,
      domain: model.domain,
      event: "models.execution.started",
    },
    `Executing model ${modelId}`
  );

  const runOptions = resolvedUserId
    ? {
        ...cleanRunnerOptions,
        ...(resolvedTimeoutMs !== null ? { timeoutMs: resolvedTimeoutMs } : {}),
        userId: resolvedUserId,
        noCharge: false,
        model,
      }
    : {
        ...cleanRunnerOptions,
        ...(resolvedTimeoutMs !== null ? { timeoutMs: resolvedTimeoutMs } : {}),
        noCharge: true,
        ...(internalReason ? { reason: internalReason } : {}),
        model,
      };

  const externalSignal = runOptions.abortSignal || null;
  const abortController = resolvedTimeoutMs !== null ? new AbortController() : null;
  let onExternalAbort = null;
  if (abortController) {
    if (externalSignal) {
      if (externalSignal.aborted) {
        abortController.abort(externalSignal.reason);
      } else {
        onExternalAbort = () => abortController.abort(externalSignal.reason);
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    runOptions.abortSignal = abortController.signal;
  }

  let rawResult;
  try {
    rawResult = await runWithOptionalTimeout(
      () => runInternal(modelId, semanticParams, runOptions),
      resolvedTimeoutMs,
      modelId,
      abortController
    );
  } finally {
    if (onExternalAbort && externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  const sanitized = sanitizeExecutionResult(rawResult);
  const rawOutput = sanitized.content || sanitized.text || "";
  const durationMs = sanitized.metadata?.durationMs ?? Math.max(0, Date.now() - startTime);

  return {
    ...sanitized,
    raw: rawOutput,
    model: sanitized.metadata?.modelId || model.id,
    durationMs,
    ...(jsonMode === true ? { json: parseJsonResponse(rawOutput) } : {}),
  };
}

/**
 * Safely hot-reloads model manifests and returns a non-leaking summary DTO
 * (never exposes raw internal registry Maps or provider/binding details).
 *
 * @returns {{ reloaded: true, models: number }}
 */
export function reloadRegistry() {
  const { models } = reloadRegistryInternal();
  invalidateModelConfigCache();
  return {
    reloaded: true,
    models: models.size,
  };
}

// ── Public System 2 Tools Gateway Exports (Minimal Sealed Surface) ────────────

export {
  getCatalog,
  ModelsError,
  ModelsValidationError,
  ModelsNotFoundError,
  ModelsConfigurationError,
  ModelsProviderError,
};
