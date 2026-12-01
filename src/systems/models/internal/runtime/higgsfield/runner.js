import {
  createHiggsfieldClient,
  APIError,
  AuthenticationError,
  BadInputError,
  CredentialsMissedError,
  NotEnoughCreditsError,
  TimeoutError as HiggsfieldTimeoutError,
  ValidationError as HiggsfieldValidationError,
} from "@higgsfield/client/v2";
import {
  ProviderRequestError,
  ProviderTransientError,
  ProviderContentPolicyError,
} from "../../errors.js";
import { createLogger, envConfig } from "#shared";

const logger = createLogger("models");

const NUMERIC_INTEGER_FIELDS = new Set([
  "duration",
  "seed",
  "batch_size",
  "fps",
]);

const NUMERIC_FLOAT_FIELDS = new Set([
  "cfg_scale",
  "style_strength",
  "custom_reference_strength",
  "image_weight",
  "strength",
]);

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNABORTED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);

function collectUrls(...sources) {
  const urls = [];
  const seen = new Set();
  const pushUrl = (entry) => {
    if (!entry) return;
    const raw = typeof entry === "string" ? entry : entry?.url || entry?.uri || entry?.image_url;
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      urls.push(trimmed);
    }
  };
  for (const src of sources) {
    if (Array.isArray(src)) {
      for (const item of src) pushUrl(item);
    } else if (src) {
      pushUrl(src);
    }
  }
  return urls;
}

/**
 * Normalizes a mapped Higgsfield payload before passing it to `client.subscribe()`.
 * Strips empty values and internal helper keys, merges canonical media helpers
 * (`_input_image`, `_images`, `_reference_images`, `_input_video`, `_reference_videos`,
 * `_audio_urls`) into provider array fields, coerces numeric inputs, and enforces
 * route-level `allowedFields` / `excludeFields` so strict `additionalProperties: false`
 * endpoints never receive unsupported parameters.
 */
export function buildHiggsfieldRequestInput(payload = {}, binding = {}) {
  const input = {};

  for (const [key, val] of Object.entries(payload || {})) {
    if (key.startsWith("_")) continue;
    if (val === undefined || val === null || val === "") continue;
    if (Array.isArray(val) && val.length === 0) continue;

    if (NUMERIC_INTEGER_FIELDS.has(key)) {
      const num = Number(val);
      if (Number.isFinite(num)) {
        input[key] = Math.trunc(num);
        continue;
      }
    } else if (NUMERIC_FLOAT_FIELDS.has(key)) {
      const num = Number(val);
      if (Number.isFinite(num)) {
        input[key] = num;
        continue;
      }
    }

    input[key] = val;
  }

  const mergedImageUrls = collectUrls(
    payload?._input_image,
    payload?._images,
    payload?._reference_images,
    payload?.image_urls
  );
  if (mergedImageUrls.length > 0) {
    input.image_urls = mergedImageUrls;
  }

  const mergedVideoUrls = collectUrls(
    payload?._input_video,
    payload?._reference_videos,
    payload?.video_urls
  );
  if (mergedVideoUrls.length > 0) {
    input.video_urls = mergedVideoUrls;
  }

  const mergedAudioUrls = collectUrls(
    payload?._audio_url,
    payload?._audio_urls,
    payload?.audio_urls
  );
  if (mergedAudioUrls.length > 0) {
    input.audio_urls = mergedAudioUrls;
  }

  // Enforce route-specific field filtering (Higgsfield schemas use additionalProperties: false)
  if (Array.isArray(binding?.allowedFields) && binding.allowedFields.length > 0) {
    const allowed = new Set(binding.allowedFields);
    for (const key of Object.keys(input)) {
      if (!allowed.has(key)) {
        delete input[key];
      }
    }
  }

  if (Array.isArray(binding?.excludeFields) && binding.excludeFields.length > 0) {
    for (const key of binding.excludeFields) {
      delete input[key];
    }
  }

  return input;
}

function extractHiggsfieldErrorMessage(err) {
  const detail = err?.responseData?.detail ?? err?.response?.data?.detail ?? err?.details;
  if (typeof detail === "string" && detail.trim()) {
    return detail.trim();
  }
  if (Array.isArray(detail) && detail.length > 0) {
    const parts = detail
      .map((item) => {
        if (typeof item === "string") return item;
        const loc = Array.isArray(item?.loc) ? item.loc.join(".") : "";
        const msg = item?.msg || item?.message || "";
        return loc && msg ? `${loc}: ${msg}` : msg || JSON.stringify(item);
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join("; ");
  }
  if (typeof err?.responseData?.error === "string" && err.responseData.error.trim()) {
    return err.responseData.error.trim();
  }
  if (typeof err?.message === "string" && err.message.trim()) {
    return err.message.trim();
  }
  return "Higgsfield SDK execution error";
}

/**
 * Classifies @higgsfield/client SDK and network errors into canonical Models System errors.
 */
export function normalizeHiggsfieldSdkError(err, providerModelId) {
  const msg = extractHiggsfieldErrorMessage(err);
  const status = typeof err?.statusCode === "number"
    ? err.statusCode
    : typeof err?.status === "number"
      ? err.status
      : typeof err?.response?.status === "number"
        ? err.response.status
        : null;

  if (
    err instanceof HiggsfieldTimeoutError ||
    err?.code === "PROVIDER_TIMEOUT" ||
    err?.name === "TimeoutError" ||
    err?.name === "AbortError" ||
    /timed?\s*out|exceeded maximum time/i.test(msg)
  ) {
    const timeoutErr = new ProviderTransientError(
      `[higgsfield] Task timed out for "${providerModelId}": ${msg}`
    );
    timeoutErr.statusCode = 504;
    timeoutErr.code = "PROVIDER_TIMEOUT";
    timeoutErr.raw = err?.responseData || err;
    return timeoutErr;
  }

  if (
    err instanceof AuthenticationError ||
    err instanceof CredentialsMissedError ||
    status === 401
  ) {
    const authErr = new ProviderRequestError(`[higgsfield] Authentication failed: ${msg}`);
    authErr.statusCode = 401;
    authErr.code = "MISSING_CREDENTIAL";
    authErr.retryable = false;
    authErr.raw = err?.responseData || err;
    return authErr;
  }

  // Higgsfield returns HTTP 403 for insufficient balance (NotEnoughCreditsError)
  const isQuota =
    err instanceof NotEnoughCreditsError ||
    status === 403 ||
    status === 402 ||
    /not enough credits|insufficient.*(credit|balance|fund)|exhausted.*balance|quota.*exceeded/i.test(msg);
  if (isQuota) {
    const quotaErr = new ProviderRequestError(`[higgsfield] Account credits exhausted: ${msg}`);
    quotaErr.statusCode = 402;
    quotaErr.code = "PROVIDER_QUOTA_EXCEEDED";
    quotaErr.retryable = false;
    quotaErr.raw = err?.responseData || err;
    return quotaErr;
  }

  if (status === 429) {
    const rateErr = new ProviderTransientError(`[higgsfield] Rate limited: ${msg}`);
    rateErr.statusCode = 429;
    rateErr.code = "RATE_LIMITED";
    rateErr.headers = err?.response?.headers || err?.headers;
    rateErr.raw = err?.responseData || err;
    return rateErr;
  }

  if (
    status === 423 ||
    (status !== null && status >= 500) ||
    NETWORK_ERROR_CODES.has(err?.code) ||
    NETWORK_ERROR_CODES.has(err?.cause?.code) ||
    /fetch failed|network error|socket hang up|admission_control_unavailable/i.test(msg)
  ) {
    const serverErr = new ProviderTransientError(`[higgsfield] Upstream unavailable: ${msg}`);
    serverErr.statusCode = status !== null && status >= 500 ? status : 503;
    serverErr.code = "PROVIDER_UNAVAILABLE";
    serverErr.headers = err?.response?.headers || err?.headers;
    serverErr.raw = err?.responseData || err;
    return serverErr;
  }

  if (/nsfw|content\s*policy|moderation|prohibited|flagged/i.test(msg)) {
    const policyErr = new ProviderContentPolicyError(`[higgsfield] Content policy violation: ${msg}`);
    policyErr.raw = err?.responseData || err;
    return policyErr;
  }

  const reqErr = new ProviderRequestError(`[higgsfield] ${msg}`);
  reqErr.statusCode =
    status ||
    (err instanceof HiggsfieldValidationError ? 422 : err instanceof BadInputError ? 400 : err instanceof APIError ? 400 : 400);
  reqErr.code = "INVALID_INPUT_REJECTED_BY_PROVIDER";
  reqErr.retryable = false;
  reqErr.raw = err?.responseData || err;
  return reqErr;
}

function runWithTimeoutAndAbort(promise, timeoutMs, providerModelId, abortSignal = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal && onAbort) {
        abortSignal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    const onAbort = () => {
      const err = new ProviderTransientError(`[higgsfield] Request aborted for "${providerModelId}"`);
      err.statusCode = 504;
      err.code = "PROVIDER_TIMEOUT";
      finish(reject, err);
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        const err = new ProviderTransientError(
          `[higgsfield] Request timed out after ${timeoutMs}ms for "${providerModelId}"`
        );
        err.statusCode = 504;
        err.code = "PROVIDER_TIMEOUT";
        finish(reject, err);
      }, timeoutMs);
      timer.unref?.();
    }

    Promise.resolve(promise).then(
      (res) => finish(resolve, res),
      (err) => finish(reject, err)
    );
  });
}

/**
 * Higgsfield AI Official SDK Runner (@higgsfield/client/v2)
 *
 * Uses per-request `createHiggsfieldClient({ credentials, ... })` instead of global `config()`
 * so concurrent requests and BYOK credentials remain strictly isolated.
 *
 * Export shape:
 *   export async function run({ provider, binding, payload, credential, timeoutMs, options }) -> rawResponse
 */
export async function run({ provider, binding, payload = {}, credential, timeoutMs, options = {} }) {
  const providerModelId = binding?.providerModelId;
  if (!providerModelId) {
    const err = new ProviderRequestError("[higgsfield] Binding is missing required providerModelId");
    err.statusCode = 500;
    err.code = "INVALID_BINDING";
    err.retryable = false;
    throw err;
  }

  const credentials = credential || envConfig.higgsfieldApiKey;
  if (!credentials && !options.sdkClient) {
    const err = new ProviderRequestError(
      "[higgsfield] No API credentials resolved — set HF_CREDENTIALS (KEY_ID:KEY_SECRET) in environment"
    );
    err.statusCode = 401;
    err.code = "MISSING_CREDENTIAL";
    err.retryable = false;
    throw err;
  }

  const pollIntervalMs =
    binding?.pollingConfig?.pollInterval && Number(binding.pollingConfig.pollInterval) > 0
      ? Number(binding.pollingConfig.pollInterval) * 1000
      : 2000;

  const effectiveTimeoutMs =
    (binding?.pollingConfig?.timeout ? Number(binding.pollingConfig.timeout) * 1000 : null) ||
    timeoutMs ||
    provider?.defaultTimeoutMs ||
    600_000;

  const extraHeaders = {};
  if (typeof options.idempotencyKey === "string" && options.idempotencyKey.trim()) {
    extraHeaders["Idempotency-Key"] = options.idempotencyKey.trim();
  }

  const client =
    options.sdkClient ||
    createHiggsfieldClient({
      credentials,
      baseURL: provider?.baseUrl || "https://api.higgsfield.ai",
      pollInterval: pollIntervalMs,
      maxPollTime: effectiveTimeoutMs,
      headers: extraHeaders,
    });

  if (!client || typeof client.subscribe !== "function") {
    const err = new ProviderRequestError(
      "[higgsfield] SDK client missing required subscribe() method"
    );
    err.statusCode = 500;
    err.retryable = false;
    throw err;
  }

  const input = buildHiggsfieldRequestInput(payload, binding);

  logger.info(
    { modelId: binding?.modelId, providerModelId },
    "[higgsfield] Submitting request via @higgsfield/client/v2"
  );

  try {
    const result = await runWithTimeoutAndAbort(
      client.subscribe(providerModelId, {
        input,
        withPolling: true,
      }),
      effectiveTimeoutMs,
      providerModelId,
      options.abortSignal
    );

    const status = typeof result?.status === "string" ? result.status.toLowerCase() : null;
    if (status === "nsfw") {
      const policyErr = new ProviderContentPolicyError(
        `[higgsfield] Content flagged by moderation for "${providerModelId}"`
      );
      policyErr.raw = result;
      throw policyErr;
    }

    if (status === "failed" || status === "canceled" || status === "cancelled") {
      const detail =
        typeof result?.error === "string" && result.error.trim()
          ? result.error.trim()
          : `Generation ended with status "${status}"`;
      const failErr = new ProviderRequestError(`[higgsfield] ${detail}`);
      failErr.statusCode = 422;
      failErr.code = "PROVIDER_JOB_FAILED";
      failErr.retryable = false;
      failErr.terminal = true;
      failErr.raw = result;
      throw failErr;
    }

    const normalized = {
      ...(result && typeof result === "object" ? result : {}),
      ...(result?.request_id ? { requestId: result.request_id } : {}),
    };

    logger.info(
      {
        modelId: binding?.modelId,
        providerModelId,
        requestId: normalized.requestId || null,
      },
      "[higgsfield] Task completed"
    );

    return normalized;
  } catch (err) {
    if (
      err instanceof ProviderRequestError ||
      err instanceof ProviderTransientError ||
      err instanceof ProviderContentPolicyError
    ) {
      throw err;
    }
    throw normalizeHiggsfieldSdkError(err, providerModelId);
  }
}

export default { run, buildHiggsfieldRequestInput, normalizeHiggsfieldSdkError };
