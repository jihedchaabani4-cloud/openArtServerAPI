/**
 * Edge /v1 Idempotency Middleware
 *
 * Implements Stripe-grade 24-hour request idempotency backed by `#shared/redis`:
 *  - Validates `Idempotency-Key` header format (`IDEMPOTENCY_KEY_REGEX`).
 *  - Attaches `req.idempotencyKey` and `req.idempotencyFingerprint` for downstream DB persistence.
 *  - Replays cached 2xx responses with `Idempotency-Key` + `Idempotency-Replayed: true`.
 *  - Rejects payload mismatches with 422 (`idempotency_key_reused_with_different_payload`).
 *  - Rejects concurrent in-flight duplicates with 409 (`idempotency_request_in_progress`, `Retry-After: 1`).
 *  - Releases keys immediately before responding on 4xx/5xx or aborted/non-JSON responses so callers can retry safely.
 */
import { AppError, ValidationError, createLogger } from "#shared";
import {
  IDEMPOTENCY_KEY_REGEX,
  IDEMPOTENCY_IN_FLIGHT_TTL_SEC,
  IDEMPOTENCY_COMPLETED_TTL_SEC,
  computeRequestFingerprint,
  idempotencyStore,
} from "#shared/redis";

const idempotencyMiddlewareLogger = createLogger("idempotency");

function createMissingIdempotencyKeyError() {
  const err = new ValidationError(
    "missing_idempotency_key",
    "Idempotency-Key header is required for this request.",
    {
      statusCode: 400,
      context: { param: "Idempotency-Key" },
    }
  );
  err.param = "Idempotency-Key";
  return err;
}

function createInvalidIdempotencyKeyError() {
  const err = new ValidationError(
    "invalid_idempotency_key",
    "Idempotency-Key must be 1 to 255 characters matching [A-Za-z0-9._:-].",
    {
      statusCode: 400,
      context: { param: "Idempotency-Key" },
    }
  );
  err.param = "Idempotency-Key";
  return err;
}

function createPayloadMismatchError() {
  const err = new ValidationError(
    "idempotency_key_reused_with_different_payload",
    "Idempotency-Key was already used with a different request payload.",
    {
      statusCode: 422,
      context: { param: "Idempotency-Key" },
    }
  );
  err.param = "Idempotency-Key";
  return err;
}

function createInFlightConflictError() {
  const err = new AppError(
    "idempotency_request_in_progress",
    "A request with this Idempotency-Key is currently in progress. Please retry shortly.",
    {
      statusCode: 409,
      retryable: true,
      context: { retry_after: 1 },
    }
  );
  err.retryAfter = 1;
  return err;
}

/**
 * Factory for `/v1` idempotency Express middleware.
 *
 * @param {{
 *   store?: ReturnType<typeof import("#shared/redis").createIdempotencyStore>,
 *   required?: boolean,
 *   inFlightTtlSec?: number,
 *   completedTtlSec?: number,
 * }} [options]
 * @returns {import("express").RequestHandler}
 */
export function createIdempotencyMiddleware({
  store = idempotencyStore,
  required = false,
  inFlightTtlSec = IDEMPOTENCY_IN_FLIGHT_TTL_SEC,
  completedTtlSec = IDEMPOTENCY_COMPLETED_TTL_SEC,
} = {}) {
  return async function v1IdempotencyMiddleware(req, res, next) {
    const rawHeader =
      typeof req.get === "function"
        ? req.get("Idempotency-Key")
        : req.headers?.["idempotency-key"];

    if (rawHeader !== undefined && rawHeader !== null && typeof rawHeader !== "string") {
      return next(createInvalidIdempotencyKeyError());
    }

    const key = typeof rawHeader === "string" ? rawHeader.trim() : "";
    if (!key) {
      if (required) {
        return next(createMissingIdempotencyKeyError());
      }
      return next();
    }

    if (!IDEMPOTENCY_KEY_REGEX.test(key)) {
      return next(createInvalidIdempotencyKeyError());
    }

    const method = String(req.method || "POST").toUpperCase();
    const requestPath = `${req.baseUrl || ""}${req.path || ""}`;
    const fingerprint = computeRequestFingerprint({
      method,
      path: requestPath,
      body: req.body,
    });

    req.idempotencyKey = key;
    req.idempotencyFingerprint = fingerprint;

    let acquireRes;
    try {
      acquireRes = await store.acquire({
        userId: req.user?.id || "anon",
        method,
        path: requestPath,
        idempotencyKey: key,
        fingerprint,
        inFlightTtlSec,
      });
    } catch (acquireErr) {
      idempotencyMiddlewareLogger.warn(
        {
          event: "idempotency.middleware_acquire_error",
          idempotencyKey: key,
          err: acquireErr?.message,
        },
        "[Idempotency] Store acquire threw unexpectedly; failing open"
      );
      return next();
    }

    if (acquireRes.outcome === "payload_mismatch") {
      return next(createPayloadMismatchError());
    }

    if (acquireRes.outcome === "in_flight") {
      if (!res.headersSent) {
        res.setHeader("Retry-After", "1");
      }
      return next(createInFlightConflictError());
    }

    if (acquireRes.outcome === "replay") {
      const replayStatus = acquireRes.entry?.status_code ?? 200;
      const replayBody = acquireRes.entry?.body === undefined ? null : acquireRes.entry.body;
      if (!res.headersSent) {
        res.setHeader("Idempotency-Key", key);
        res.setHeader("Idempotency-Replayed", "true");
      }
      return res.status(replayStatus).json(replayBody);
    }

    // outcome === "acquired"
    const originalJson = res.json.bind(res);
    const bypassed = Boolean(acquireRes.bypassed);
    let jsonIntercepted = false;
    let released = false;

    const releaseOnce = async () => {
      if (bypassed || released) return;
      released = true;
      try {
        await store.release({ key: acquireRes.key });
      } catch (releaseErr) {
        idempotencyMiddlewareLogger.warn(
          {
            event: "idempotency.middleware_release_error",
            key: acquireRes.key,
            err: releaseErr?.message,
          },
          "[Idempotency] Failed to release idempotency key"
        );
      }
    };

    const onFinalizeWithoutJson = () => {
      if (!jsonIntercepted) {
        void releaseOnce();
      }
    };

    if (typeof res.once === "function") {
      res.once("finish", onFinalizeWithoutJson);
      res.once("close", onFinalizeWithoutJson);
    } else if (typeof res.on === "function") {
      res.on("finish", onFinalizeWithoutJson);
      res.on("close", onFinalizeWithoutJson);
    }

    res.json = function idempotentJson(body) {
      if (jsonIntercepted) {
        return originalJson(body);
      }
      jsonIntercepted = true;

      const statusCode = res.statusCode || 200;
      const isSuccess = statusCode >= 200 && statusCode < 300;

      (async () => {
        if (isSuccess) {
          if (!bypassed) {
            try {
              await store.complete({
                key: acquireRes.key,
                fingerprint,
                statusCode,
                body,
                ttlSec: completedTtlSec,
              });
            } catch (completeErr) {
              idempotencyMiddlewareLogger.warn(
                {
                  event: "idempotency.middleware_complete_error",
                  key: acquireRes.key,
                  err: completeErr?.message,
                },
                "[Idempotency] Failed to persist completed idempotency response"
              );
            }
          }
          if (!res.headersSent) {
            res.setHeader("Idempotency-Key", key);
          }
        } else {
          await releaseOnce();
        }

        if (!res.writableEnded && !res.destroyed) {
          originalJson(body);
        }
      })().catch((finalizeErr) => {
        idempotencyMiddlewareLogger.warn(
          {
            event: "idempotency.middleware_finalize_error",
            key: acquireRes.key,
            err: finalizeErr?.message,
          },
          "[Idempotency] Unexpected error finalizing idempotent response"
        );
        if (!res.writableEnded && !res.destroyed) {
          try {
            originalJson(body);
          } catch {
            // Response socket already closed
          }
        }
      });

      return res;
    };

    return next();
  };
}

export const idempotencyMiddleware = createIdempotencyMiddleware();

export default idempotencyMiddleware;
