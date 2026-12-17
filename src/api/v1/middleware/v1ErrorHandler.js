/**
 * Edge /v1 Not-Found & Error Handler Middleware
 *
 * Emits canonical /v1 { error } envelopes across all 4xx/5xx outcomes,
 * sets X-API-Version + Retry-After headers when applicable, and logs
 * structured events via createLogger("http").
 */
import {
  createLogger,
  envConfig,
  getContext,
  V1_ERROR_TYPES,
  toV1ErrorResponse,
} from "#shared";

const httpLogger = createLogger("http");

/**
 * Canonical /v1 404 handler for unmatched routes.
 */
export function v1NotFoundHandler(req, res) {
  const requestId = req?.id ?? getContext()?.requestId ?? null;
  res.setHeader("X-API-Version", envConfig.apiVersion);
  res.setHeader("X-Content-Type-Options", "nosniff");

  return res.status(404).json({
    error: {
      type: V1_ERROR_TYPES.NOT_FOUND_ERROR,
      code: "route_not_found",
      message: "Route not found",
      retryable: false,
      request_id: requestId,
    },
  });
}

/**
 * Canonical /v1 Express error-handling middleware (4-argument signature required by Express).
 */
export function v1ErrorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  let normalizedErr = err;
  if (err?.type === "entity.parse.failed") {
    normalizedErr = {
      type: "entity.parse.failed",
      statusCode: 400,
      code: "invalid_json",
      message: "Malformed JSON in request body.",
    };
  } else if (
    err?.type === "entity.too.large" ||
    err?.code === "LIMIT_FILE_SIZE" ||
    err?.statusCode === 413 ||
    err?.status === 413
  ) {
    normalizedErr = {
      type: err?.type,
      statusCode: 413,
      code: err?.code === "LIMIT_FILE_SIZE" ? "LIMIT_FILE_SIZE" : "payload_too_large",
      message:
        err?.code === "LIMIT_FILE_SIZE"
          ? "Uploaded file exceeds maximum allowed size."
          : "Request payload exceeds allowed limit.",
    };
  }

  const requestId = req?.id ?? getContext()?.requestId ?? null;
  const { statusCode, headers, body } = toV1ErrorResponse(normalizedErr, { requestId });

  if (statusCode >= 500) {
    httpLogger.error(
      {
        event: "http.v1.error",
        statusCode,
        errorCode: body.error.code,
        requestId: body.error.request_id,
        err,
      },
      `${statusCode} - ${err?.message || "Internal server error"}`
    );
  } else {
    httpLogger.warn(
      {
        event: "http.v1.warning",
        statusCode,
        errorCode: body.error.code,
        requestId: body.error.request_id,
        err: { message: err?.message, code: body.error.code },
      },
      `${statusCode} - ${err?.message || body.error.message}`
    );
  }

  res.setHeader("X-API-Version", envConfig.apiVersion);
  res.setHeader("X-Content-Type-Options", "nosniff");
  for (const [headerName, headerValue] of Object.entries(headers || {})) {
    res.setHeader(headerName, headerValue);
  }

  return res.status(statusCode).json(body);
}

export default {
  v1NotFoundHandler,
  v1ErrorHandler,
};
