/**
 * LLMService.js
 * @owns System 2: Models Management — Central Platform Unified LLM & Multimodal Vision Service.
 *
 * Single Source of Truth for all LLM operations across the platform
 * (Element Analysis, LLM Workflow Nodes, Prompt Engineering, and Vision).
 * Backed 100% by the central Models Management System
 * with Google Gemini 2.0 Flash as the default workhorse model.
 */
import { getModel } from "../registry/modelRegistry.js";
import { run as runInternal } from "../execution/modelRunner.js";
import { ProviderTransientError, ValidationError } from "../errors.js";
import { createLogger, LogEvents } from "#shared";

function run(modelFamily, semanticParams = {}, options = {}) {
  const model = getModel(modelFamily);
  return runInternal(modelFamily, semanticParams, { ...options, model });
}

async function runWithTimeout(promiseFactory, timeoutMs, model, abortController = null) {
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
        `LLM request for model "${model}" timed out after ${timeoutMs}ms`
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

const logger = createLogger("llm");

export const ALLOWED_INTERNAL_REASONS = Object.freeze([
  "internal-platform-llm",
  "internal-platform-moderation",
  "internal-prompt-optimization",
  "internal-system-test",
]);

export class BillingContextMissingError extends Error {
  constructor(message = "LLMService: userId is required for charged operations unless authorized with an approved internal platform reason.") {
    super(message);
    this.name = "BillingContextMissingError";
    this.code = "BILLING_CONTEXT_MISSING";
    this.category = "SERVER_FAULT";
    this.statusCode = 500;
  }
}

export class LLMService {
  constructor({ defaultModel = "gemini-3.1-flash-lite" } = {}) {
    this.defaultModel = defaultModel;
    logger.debug({ defaultModel: this.defaultModel }, `[LLMService] Initialized with default model "${this.defaultModel}"`);
  }

  /**
   * Core generation method (supports Text, Vision, and JSON parsing).
   *
   * @param {Object} params
   * @param {string} params.prompt - Main user prompt
   * @param {string} [params.systemInstruction=""] - System prompt / role directives
   * @param {string[]} [params.images=[]] - Array of Base64 or image URLs for multimodal vision
   * @param {boolean} [params.jsonMode=false] - Whether output should be parsed as JSON
   * @param {string} [params.model] - Model override (defaults to this.defaultModel)
   * @param {number} [params.temperature=0.4] - Sampling temperature
   * @param {string} [params.userId] - Authenticated user identifier (mandatory unless explicit internal reason)
   * @param {number|null} [params.maxTokens=null] - Optional output token limit forwarded as canonical max_tokens
   * @param {Object} [params.options={}] - Extra runner options (e.g. sdkClient for testing)
   * @returns {Promise<{ raw: string, content: string, json?: object, model: string, durationMs: number }>}
   */
  async generate({
    prompt,
    systemInstruction = "",
    images = [],
    jsonMode = false,
    model = this.defaultModel,
    temperature = 0.4,
    userId = null,
    timeoutMs = null,
    maxTokens = undefined,
    options = {},
  }) {
    const startTime = performance.now();

    const resolvedUserId = userId || options.userId || null;
    const isInternal = Boolean(options.internal || options.isInternal);
    const internalReason = options.reason || null;
    const rawTimeoutMs = timeoutMs ?? options.timeoutMs ?? null;
    const rawMaxTokens = maxTokens !== undefined ? maxTokens : options.maxTokens;
    const resolvedTimeoutMs =
      typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
        ? rawTimeoutMs
        : null;

    // Enforce billing identity: require userId unless caller provides an explicit, approved internal platform flag
    if (!resolvedUserId) {
      if (!isInternal || !ALLOWED_INTERNAL_REASONS.includes(internalReason)) {
        logger.error(
          {
            event: "billing.context_missing",
            isInternal,
            internalReason,
            runId: options.runId || null,
            route: options.route || null,
            caller: options.caller || null,
          },
          `[LLMService] BILLING_CONTEXT_MISSING: userId is required for charged LLM calls (caller="${options.caller || 'unknown'}", runId="${options.runId || 'none'}", route="${options.route || 'none'}")`
        );
        throw new BillingContextMissingError();
      }
    }

    if (
      rawMaxTokens !== undefined &&
      rawMaxTokens !== null &&
      (typeof rawMaxTokens !== "number" || !Number.isInteger(rawMaxTokens) || rawMaxTokens <= 0)
    ) {
      throw new ValidationError('Parameter "max_tokens" must be a positive integer', {
        field: "max_tokens",
      });
    }

    const fullPrompt = systemInstruction
      ? `${systemInstruction}\n\n${prompt}`
      : prompt;

    const messages = [{ role: "user", content: fullPrompt }];

    logger.debug(
      {
        model,
        promptLength: prompt?.length || 0,
        hasSystemInstruction: Boolean(systemInstruction),
        imagesCount: images.length,
        jsonMode,
        temperature,
        event: LogEvents.PROVIDER_REQUEST_STARTED,
      },
      `[LLMService] Request started for model "${model}" (images: ${images.length}, jsonMode: ${jsonMode})`
    );

    let result;
    try {
      // Strip request-controlled and caller-supplied financial flags to prevent tampering
      const {
        noCharge: _ignoredNoCharge,
        internal: _ignoredInternal,
        isInternal: _ignoredIsInternal,
        reason: _ignoredReason,
        maxTokens: _ignoredMaxTokens,
        ...cleanOptions
      } = options;

      const runOptions = resolvedUserId
        ? {
            ...cleanOptions,
            ...(resolvedTimeoutMs !== null ? { timeoutMs: resolvedTimeoutMs } : {}),
            userId: resolvedUserId,
            noCharge: false,
          }
        : {
            ...cleanOptions,
            ...(resolvedTimeoutMs !== null ? { timeoutMs: resolvedTimeoutMs } : {}),
            noCharge: true,
            reason: internalReason,
          };

      const abortController = resolvedTimeoutMs !== null ? new AbortController() : null;
      const runOptionsWithSignal = abortController
        ? { ...runOptions, abortSignal: runOptions.abortSignal || abortController.signal }
        : runOptions;

      result = await runWithTimeout(
        () =>
          run(
            model,
            {
              messages,
              images,
              temperature,
              ...(rawMaxTokens !== undefined && rawMaxTokens !== null ? { max_tokens: rawMaxTokens } : {}),
            },
            runOptionsWithSignal
          ),
        resolvedTimeoutMs,
        model,
        abortController
      );
    } catch (err) {
      const durationMs = Math.round(performance.now() - startTime);
      logger.error(
        {
          model,
          durationMs,
          error: err.message,
          code: err.code || "LLM_GENERATION_FAILED",
          statusCode: err.statusCode || 500,
          event: LogEvents.PROVIDER_REQUEST_FAILED,
        },
        `[LLMService] Request failed after ${durationMs}ms for model "${model}": ${err.message}`
      );
      throw err;
    }

    const durationMs = Math.round(performance.now() - startTime);
    const rawOutput = result.content || result.text || "";

    let jsonResult = null;
    if (jsonMode) {
      jsonResult = this.parseJSON(rawOutput);
    }

    logger.info(
      {
        model: result.metadata?.modelId || model,
        durationMs,
        outputLength: rawOutput.length,
        jsonParsed: Boolean(jsonResult),
        event: LogEvents.PROVIDER_REQUEST_COMPLETED,
      },
      `[LLMService] Completed in ${durationMs}ms for model "${model}"`
    );

    return {
      raw: rawOutput,
      content: rawOutput,
      json: jsonResult,
      model: result.metadata?.modelId || model,
      durationMs,
    };
  }

  /**
   * Helper: Text generation
   */
  async generateText({ prompt, systemInstruction = "", temperature = 0.7, model = this.defaultModel, userId = null, options = {} }) {
    logger.debug({ model, promptSnippet: prompt?.slice(0, 80) }, `[LLMService] generateText called`);
    const res = await this.generate({
      prompt,
      systemInstruction,
      temperature,
      model,
      userId: userId || options.userId,
      options,
    });
    return res.content;
  }

  /**
   * Helper: Structured JSON generation
   */
  async generateJSON({ prompt, systemInstruction = "", temperature = 0.4, model = this.defaultModel, userId = null, options = {} }) {
    logger.debug({ model, promptSnippet: prompt?.slice(0, 80) }, `[LLMService] generateJSON called`);
    const res = await this.generate({
      prompt,
      systemInstruction,
      jsonMode: true,
      temperature,
      model,
      userId: userId || options.userId,
      options,
    });
    return res.json || this.parseJSON(res.raw);
  }

  /**
   * Helper: Multimodal Vision analysis
   */
  async analyzeVision({ images = [], prompt, systemInstruction = "", jsonMode = true, model = this.defaultModel, userId = null, options = {} }) {
    logger.info(
      { model, imagesCount: images.length, promptSnippet: prompt?.slice(0, 80) },
      `[LLMService] analyzeVision called for ${images.length} image(s)`
    );
    return this.generate({
      prompt,
      systemInstruction,
      images: images.slice(0, 6),
      jsonMode,
      model,
      userId: userId || options.userId,
      options,
    });
  }

  /**
   * Robust JSON extraction from LLM text responses, stripping markdown blocks.
   */
  parseJSON(rawText = "") {
    if (!rawText) {
      logger.warn("[LLMService] Empty raw text passed to parseJSON");
      return null;
    }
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
    } catch (err) {
      logger.warn({ rawSnippet: rawText.slice(0, 200), error: err.message }, `[LLMService] Failed to parse JSON from LLM response`);
      return null;
    }
  }
}

export const llmService = new LLMService();
export default llmService;
