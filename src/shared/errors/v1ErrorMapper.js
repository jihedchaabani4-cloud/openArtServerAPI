/**
 * Canonical /v1 Error Mapper (#shared)
 *
 * Maps any operational, validation, domain, Express, or unexpected error into the
 * standard /v1 error envelope:
 *   { error: { type, code, message, param?, details?, retryable, request_id } }
 *
 * Pure kernel module: zero Express, DB, or Redis coupling.
 */
import { scrubSensitiveText } from "./sanitizeError.js";
import { getContext } from "../logger/context.js";

export const V1_ERROR_TYPES = Object.freeze({
  AUTHENTICATION_ERROR: "authentication_error",
  AUTHORIZATION_ERROR: "authorization_error",
  NOT_FOUND_ERROR: "not_found_error",
  VALIDATION_ERROR: "validation_error",
  BILLING_ERROR: "billing_error",
  CONFLICT_ERROR: "conflict_error",
  RATE_LIMIT_ERROR: "rate_limit_error",
  UPSTREAM_ERROR: "upstream_error",
  INTERNAL_ERROR: "internal_error",
});

export const V1_ERROR_DETAILS_ALLOWLIST = Object.freeze([
  "issues",
  "required_credits",
  "available_credits",
  "shortfall_credits",
  "currency",
  "remaining_links",
  "required_scopes",
  "limit",
  "max",
  "current",
  "retry_after",
]);

const DEFAULT_CODE_BY_STATUS = Object.freeze({
  400: "invalid_request",
  401: "unauthorized",
  402: "payment_required",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "payload_too_large",
  422: "validation_error",
  429: "rate_limit_exceeded",
  502: "upstream_error",
  503: "service_unavailable",
  500: "internal_server_error",
});

const DEFAULT_MESSAGE_BY_STATUS = Object.freeze({
  400: "Invalid request parameters.",
  401: "Authentication required.",
  402: "Payment or credits required.",
  403: "Access forbidden.",
  404: "Resource not found.",
  409: "Resource conflict.",
  413: "Request payload exceeds allowed limit.",
  422: "Unprocessable request.",
  429: "Too many requests. Please try again later.",
  502: "Upstream service error.",
  503: "Service temporarily unavailable. Please try again shortly.",
  500: "Internal server error",
});

const GENERIC_INTERNAL_CODES = new Set(["app_error", "crud_error"]);

/**
 * Normalizes any error code string (UPPER_SNAKE, camelCase, PascalCase, kebab-case)
 * into lowercase snake_case.
 *
 * @param {unknown} rawCode
 * @returns {string}
 */
export function normalizeErrorCode(rawCode) {
  if (typeof rawCode !== "string") return "";
  const trimmed = rawCode.trim();
  if (!trimmed) return "";
  return trimmed
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function mapStatusToV1Type(statusCode) {
  switch (statusCode) {
    case 401:
      return V1_ERROR_TYPES.AUTHENTICATION_ERROR;
    case 403:
      return V1_ERROR_TYPES.AUTHORIZATION_ERROR;
    case 404:
      return V1_ERROR_TYPES.NOT_FOUND_ERROR;
    case 400:
    case 413:
    case 422:
      return V1_ERROR_TYPES.VALIDATION_ERROR;
    case 402:
      return V1_ERROR_TYPES.BILLING_ERROR;
    case 409:
      return V1_ERROR_TYPES.CONFLICT_ERROR;
    case 429:
      return V1_ERROR_TYPES.RATE_LIMIT_ERROR;
    case 502:
    case 503:
      return V1_ERROR_TYPES.UPSTREAM_ERROR;
    default:
      return V1_ERROR_TYPES.INTERNAL_ERROR;
  }
}

function resolveStatusCode(err) {
  if (err?.type === "entity.parse.failed") {
    return 400;
  }
  if (err?.type === "entity.too.large" || err?.code === "LIMIT_FILE_SIZE") {
    return 413;
  }
  if (typeof err?.statusCode === "number" && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode <= 599) {
    return err.statusCode;
  }
  if (typeof err?.status === "number" && Number.isInteger(err.status) && err.status >= 400 && err.status <= 599) {
    return err.status;
  }
  return 500;
}

function extractRetryAfter(err) {
  const candidates = [
    err?.retryAfter,
    err?.retry_after,
    err?.details?.retry_after,
    err?.context?.retryAfter,
    err?.context?.retry_after,
  ];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === "") continue;
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      return Math.max(1, Math.ceil(num));
    }
  }
  return null;
}

function sanitizeIssues(rawIssues) {
  if (!Array.isArray(rawIssues)) return undefined;
  return rawIssues
    .filter((issue) => issue && typeof issue === "object")
    .map((issue) => ({
      path: Array.isArray(issue.path)
        ? issue.path.map((segment) => String(segment)).join(".")
        : String(issue.path ?? ""),
      message: scrubSensitiveText(String(issue.message ?? "Invalid value"), "Invalid value"),
      code: normalizeErrorCode(issue.code) || "custom",
    }));
}

function extractAllowlistedDetails(err, retryAfter) {
  const srcDetails = err?.details && typeof err.details === "object" && !Array.isArray(err.details) ? err.details : {};
  const srcContext = err?.context && typeof err.context === "object" && !Array.isArray(err.context) ? err.context : {};
  const out = {};

  for (const key of V1_ERROR_DETAILS_ALLOWLIST) {
    let val;
    if (srcDetails[key] !== undefined) {
      val = srcDetails[key];
    } else if (srcContext[key] !== undefined) {
      val = srcContext[key];
    } else if (err && typeof err === "object" && err[key] !== undefined) {
      val = err[key];
    }

    if (val === undefined) continue;

    if (key === "issues") {
      const cleanedIssues = sanitizeIssues(val);
      if (cleanedIssues && cleanedIssues.length > 0) {
        out.issues = cleanedIssues;
      }
    } else {
      out[key] = val;
    }
  }

  // Translate legacy InsufficientCreditsError fields (required/available) into canonical allowlisted keys
  const reqVal = out.required_credits ?? err?.required ?? srcContext.required;
  const availVal = out.available_credits ?? err?.available ?? srcContext.available;
  if (typeof reqVal === "number" && Number.isFinite(reqVal)) {
    out.required_credits = reqVal;
  }
  if (typeof availVal === "number" && Number.isFinite(availVal)) {
    out.available_credits = availVal;
  }
  if (
    out.shortfall_credits === undefined &&
    typeof out.required_credits === "number" &&
    typeof out.available_credits === "number"
  ) {
    out.shortfall_credits = Math.max(0, out.required_credits - out.available_credits);
  }

  if (out.retry_after === undefined && retryAfter !== null) {
    out.retry_after = retryAfter;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Converts any error into a canonical /v1 HTTP response payload.
 *
 * @param {unknown} err
 * @param {{ requestId?: string | null }} [options]
 * @returns {{ statusCode: number, headers: Record<string, string>, body: { error: object } }}
 */
export function toV1ErrorResponse(err, { requestId } = {}) {
  const statusCode = resolveStatusCode(err);
  const type = mapStatusToV1Type(statusCode);
  const resolvedRequestId = requestId !== undefined ? (requestId ?? null) : (getContext()?.requestId ?? null);

  const rawCode = typeof err?.code === "string" && err.code.trim()
    ? err.code.trim()
    : (typeof err?.errorCode === "string" && err.errorCode.trim() ? err.errorCode.trim() : "");
  const rawCodeUpper = rawCode.toUpperCase();
  const retryAfter = extractRetryAfter(err);

  const isIntentionalRetryable503 =
    statusCode === 503 && (retryAfter !== null || rawCodeUpper === "SERVICE_UNAVAILABLE");
  const isUnexpected5xx = statusCode >= 500 && !isIntentionalRetryable503;

  if (isUnexpected5xx) {
    return {
      statusCode,
      headers: {},
      body: {
        error: {
          type,
          code: "internal_server_error",
          message: "Internal server error",
          retryable: false,
          request_id: resolvedRequestId,
        },
      },
    };
  }

  const headers = {};
  if (statusCode === 429 && retryAfter !== null) {
    headers["Retry-After"] = String(retryAfter);
  } else if (isIntentionalRetryable503) {
    headers["Retry-After"] = String(retryAfter ?? 5);
  }

  let code;
  if (err?.type === "entity.parse.failed") {
    code = "invalid_json";
  } else if (
    statusCode === 413 &&
    (err?.type === "entity.too.large" || rawCodeUpper === "LIMIT_FILE_SIZE" || !rawCodeUpper || rawCodeUpper === "APP_ERROR")
  ) {
    code = "payload_too_large";
  } else {
    const normalized = normalizeErrorCode(rawCode);
    code = normalized && !GENERIC_INTERNAL_CODES.has(normalized)
      ? normalized
      : (DEFAULT_CODE_BY_STATUS[statusCode] || "invalid_request");
  }

  let message;
  if (err?.type === "entity.parse.failed") {
    message = "Malformed JSON in request body.";
  } else if (statusCode === 413 && err?.code === "LIMIT_FILE_SIZE") {
    message = "Uploaded file exceeds maximum allowed size.";
  } else if (statusCode === 413 && err?.type === "entity.too.large") {
    message = "Request payload exceeds allowed limit.";
  } else {
    const rawMsg = err?.safeMessage || err?.userMessage || err?.message;
    const fallback = DEFAULT_MESSAGE_BY_STATUS[statusCode] || "Request failed.";
    message = scrubSensitiveText(typeof rawMsg === "string" ? rawMsg : "", fallback);
  }

  const rawParam = err?.param ?? err?.context?.param;
  const param = typeof rawParam === "string" && rawParam.trim() ? rawParam.trim() : undefined;

  const details = extractAllowlistedDetails(err, retryAfter);

  const retryable =
    statusCode === 429 || isIntentionalRetryable503
      ? (err?.retryable !== undefined ? Boolean(err.retryable) : true)
      : Boolean(err?.retryable ?? false);

  return {
    statusCode,
    headers,
    body: {
      error: {
        type,
        code,
        message,
        ...(param ? { param } : {}),
        ...(details ? { details } : {}),
        retryable,
        request_id: resolvedRequestId,
      },
    },
  };
}

export default {
  V1_ERROR_TYPES,
  V1_ERROR_DETAILS_ALLOWLIST,
  normalizeErrorCode,
  toV1ErrorResponse,
};
