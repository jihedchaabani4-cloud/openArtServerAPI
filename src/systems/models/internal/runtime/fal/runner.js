import {
  createFalClient,
  ApiError,
  ValidationError as FalValidationError,
} from "@fal-ai/client";
import {
  ProviderRequestError,
  ProviderTransientError,
  ProviderContentPolicyError,
} from "../../errors.js";
import { createLogger, envConfig } from "#shared";

const logger = createLogger("models");

const NUMERIC_INTEGER_FIELDS = new Set([
  "seed",
  "num_images",
  "num_inference_steps",
  "target_fps",
  "texture",
]);
const NUMERIC_FLOAT_FIELDS = new Set([
  "upscale_factor",
  "guidance_scale",
  "creativity",
  "sharpen",
  "denoise",
  "fix_compression",
  "strength",
  "detail",
  "face_enhancement_strength",
  "face_enhancement_creativity",
  "noise",
  "compression",
  "halo",
  "recover_detail",
  "grain",
  "softness",
  "sharp",
  "realism",
]);

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);

function collectImageUrls(...sources) {
  const urls = [];
  const seen = new Set();
  const pushUrl = (entry) => {
    if (!entry) return;
    const raw = typeof entry === "string" ? entry : entry?.url || entry?.uri;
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
 * Normalizes a mapped fal.ai payload before passing it to `client.subscribe()`.
 * Strips empty values and internal helper keys, merges canonical image helpers
 * (`_input_image`, `_images`, `_reference_images`) into `image_urls`, and
 * coerces numeric string inputs.
 */
export function buildFalRequestInput(payload = {}) {
  const input = {};

  for (const [key, val] of Object.entries(payload || {})) {
    if (key.startsWith("_")) continue;
    if (val === undefined || val === null || val === "") continue;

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

  const mergedImageUrls = collectImageUrls(
    payload?._input_image,
    payload?._images,
    payload?._reference_images,
    payload?.image_urls
  );
  if (mergedImageUrls.length > 0) {
    input.image_urls = mergedImageUrls;
  }

  return input;
}

function extractFalErrorMessage(err) {
  const detail = err?.body?.detail ?? err?.detail;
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
  if (typeof err?.message === "string" && err.message.trim()) {
    return err.message.trim();
  }
  return "fal.ai SDK execution error";
}

/**
 * Classifies @fal-ai/client and network errors into canonical Models System errors.
 */
export function normalizeFalSdkError(err, providerModelId) {
  const msg = extractFalErrorMessage(err);
  const status = typeof err?.status === "number"
    ? err.status
    : typeof err?.statusCode === "number"
      ? err.statusCode
      : typeof err?.body?.status === "number"
        ? err.body.status
        : null;

  if (
    err?.code === "PROVIDER_TIMEOUT" ||
    err?.name === "TimeoutError" ||
    err?.name === "AbortError" ||
    /timed?\s*out/i.test(msg)
  ) {
    const timeoutErr = new ProviderTransientError(`[fal] Task timed out for "${providerModelId}": ${msg}`);
    timeoutErr.statusCode = 504;
    timeoutErr.code = "PROVIDER_TIMEOUT";
    timeoutErr.raw = err?.body || err;
    return timeoutErr;
  }

  if (status === 401 || status === 403) {
    const authErr = new ProviderRequestError(`[fal] Authentication failed: ${msg}`);
    authErr.statusCode = status;
    authErr.code = "MISSING_CREDENTIAL";
    authErr.retryable = false;
    authErr.raw = err?.body || err;
    return authErr;
  }

  const isQuota =
    status === 402 ||
    /insufficient.*(credit|balance|fund)|exhausted.*balance|quota.*exceeded|locked.*balance|top up/i.test(msg);
  if (isQuota) {
    const quotaErr = new ProviderRequestError(`[fal] Account credits exhausted: ${msg}`);
    quotaErr.statusCode = 402;
    quotaErr.code = "PROVIDER_QUOTA_EXCEEDED";
    quotaErr.retryable = false;
    quotaErr.raw = err?.body || err;
    return quotaErr;
  }

  if (status === 429) {
    const rateErr = new ProviderTransientError(`[fal] Rate limited: ${msg}`);
    rateErr.statusCode = 429;
    rateErr.code = "RATE_LIMITED";
    rateErr.raw = err?.body || err;
    return rateErr;
  }

  if (
    (status !== null && status >= 500) ||
    NETWORK_ERROR_CODES.has(err?.code) ||
    NETWORK_ERROR_CODES.has(err?.cause?.code) ||
    /fetch failed|network error|socket hang up/i.test(msg)
  ) {
    const serverErr = new ProviderTransientError(`[fal] Upstream unavailable: ${msg}`);
    serverErr.statusCode = status !== null && status >= 500 ? status : 502;
    serverErr.code = "PROVIDER_UNAVAILABLE";
    serverErr.raw = err?.body || err;
    return serverErr;
  }

  if (
    status === 422 &&
    /nsfw|content\s*policy|safety\s*checker|prohibited|flagged/i.test(msg)
  ) {
    const policyErr = new ProviderContentPolicyError(`[fal] Content policy violation: ${msg}`);
    policyErr.raw = err?.body || err;
    return policyErr;
  }

  const reqErr = new ProviderRequestError(`[fal] ${msg}`);
  reqErr.statusCode =
    status ||
    (err instanceof FalValidationError ? 422 : err instanceof ApiError ? 400 : 400);
  reqErr.code = "INVALID_INPUT_REJECTED_BY_PROVIDER";
  reqErr.retryable = false;
  reqErr.raw = err?.body || err;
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
      const err = new ProviderTransientError(`[fal] Request aborted for "${providerModelId}"`);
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
          `[fal] Request timed out after ${timeoutMs}ms for "${providerModelId}"`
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
 * fal.ai Official SDK Runner (@fal-ai/client)
 *
 * Uses per-request `createFalClient({ credentials })` instead of global `fal.config()`
 * so concurrent requests and BYOK credentials remain strictly isolated.
 *
 * Export shape:
 *   export async function run({ provider, binding, payload, credential, timeoutMs, options }) -> rawResponse
 */
export async function run({ provider, binding, payload = {}, credential, timeoutMs, options = {} }) {
  const providerModelId = binding?.providerModelId;
  if (!providerModelId) {
    const err = new ProviderRequestError("[fal] Binding is missing required providerModelId");
    err.statusCode = 500;
    err.code = "INVALID_BINDING";
    err.retryable = false;
    throw err;
  }

  const apiKey = credential || envConfig.falApiKey;
  if (!apiKey && !options.sdkClient) {
    const err = new ProviderRequestError(
      "[fal] No API key resolved — set FAL_KEY in environment"
    );
    err.statusCode = 401;
    err.code = "MISSING_CREDENTIAL";
    err.retryable = false;
    throw err;
  }

  const client = options.sdkClient || createFalClient({ credentials: apiKey });
  if (!client || typeof client.subscribe !== "function") {
    const err = new ProviderRequestError("[fal] SDK client missing required subscribe() method");
    err.statusCode = 500;
    err.retryable = false;
    throw err;
  }

  const input = buildFalRequestInput(payload);
  const pollIntervalMs =
    binding?.pollingConfig?.pollInterval && Number(binding.pollingConfig.pollInterval) > 0
      ? Number(binding.pollingConfig.pollInterval) * 1000
      : undefined;

  const effectiveTimeoutMs =
    (binding?.pollingConfig?.timeout ? Number(binding.pollingConfig.timeout) * 1000 : null) ||
    timeoutMs ||
    provider?.defaultTimeoutMs ||
    300_000;

  logger.info(
    { modelId: binding?.modelId, providerModelId },
    "[fal] Submitting request via @fal-ai/client"
  );

  try {
    const subscribeOptions = {
      input,
      logs: false,
      ...(pollIntervalMs ? { pollInterval: pollIntervalMs } : {}),
    };

    const result = await runWithTimeoutAndAbort(
      client.subscribe(providerModelId, subscribeOptions),
      effectiveTimeoutMs,
      providerModelId,
      options.abortSignal
    );

    const data =
      result?.data && typeof result.data === "object"
        ? result.data
        : result && typeof result === "object"
          ? result
          : {};

    const normalized = {
      ...data,
      ...(result?.requestId ? { requestId: result.requestId } : {}),
    };

    logger.info(
      {
        modelId: binding?.modelId,
        providerModelId,
        requestId: normalized.requestId || null,
      },
      "[fal] Task completed"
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
    throw normalizeFalSdkError(err, providerModelId);
  }
}

export default { run, buildFalRequestInput, normalizeFalSdkError };
