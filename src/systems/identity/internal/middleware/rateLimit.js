import crypto from "crypto";
import { RateLimiterMemory } from "rate-limiter-flexible";
import {
  RATE_LIMIT_POLICIES,
  createLogger,
  envConfig,
  getContext,
  toV1ErrorResponse,
  AppError,
  ValidationError,
} from "#shared";
import { rateLimitRedisConnection } from "#shared/redis";

const systemLogger = createLogger("ratelimit");
let lastAuthOutageLog = 0;

/**
 * Generic Rate Limit Middleware
 * ─────────────────────────────────────────────────────────────────────────────
 * Outage Policies:
 *   - failPolicy: "insurance" (Auth routes): Uses in-memory insuranceLimiter per instance.
 *     Degrades safely when Redis is down; logs error once per 60s window.
 *   - failPolicy: "close" (Expensive AI routes): Fails closed with 503 SERVICE_UNAVAILABLE + Retry-After.
 *   - Default (Wallet / Read): Fails open.
 *
 * Standard Headers:
 *   Emits `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset`
 *   (integer delta-seconds >= 1) on BOTH allowed (2xx) and blocked (429) responses
 *   (plus `Retry-After` on 429). When multiple limiters execute on the same request,
 *   the tightest remaining bucket header is retained.
 * ─────────────────────────────────────────────────────────────────────────────
 */

// ── Limiter instance cache (one per policy, created on first use) ─────────────
const _limiters = new Map();
const _insuranceLimiters = new Map();

// Tracks tightest rate-limit bucket emitted per response object across chained limiters
const _appliedRateLimitState = new WeakMap();

export function resetLimitersForTest() {
  if (!envConfig.isTest) {
    throw new Error("[rateLimit] resetLimitersForTest is only permitted when NODE_ENV === 'test'");
  }
  _limiters.clear();
  _insuranceLimiters.clear();
}

export function setLimiterForTest(key, limiter) {
  if (!envConfig.isTest) {
    throw new Error("[rateLimit] setLimiterForTest is only permitted when NODE_ENV === 'test'");
  }
  _limiters.set(key, limiter);
}

function computeResetSeconds(msBeforeNext) {
  return Math.max(1, Math.ceil((Number(msBeforeNext) || 0) / 1000));
}

function applyRateLimitHeaders(res, { limit, remaining, resetSec }, { force = false } = {}) {
  if (!res || typeof res.setHeader !== "function") return;

  const safeLimit = Math.max(0, Number.isFinite(limit) ? Math.trunc(limit) : 0);
  const safeRemaining = Math.max(0, Math.min(safeLimit, Number.isFinite(remaining) ? Math.trunc(remaining) : 0));
  const safeReset = Math.max(1, Number.isFinite(resetSec) ? Math.trunc(resetSec) : 1);

  const prev = _appliedRateLimitState.get(res);
  const isTighter =
    force ||
    !prev ||
    safeRemaining < prev.remaining ||
    (safeRemaining === prev.remaining && safeReset > prev.resetSec);

  if (isTighter) {
    _appliedRateLimitState.set(res, { limit: safeLimit, remaining: safeRemaining, resetSec: safeReset });
    res.setHeader("RateLimit-Limit", String(safeLimit));
    res.setHeader("RateLimit-Remaining", String(safeRemaining));
    res.setHeader("RateLimit-Reset", String(safeReset));
  }
}

function isV1Request(req, res) {
  const url = req?.originalUrl || req?.baseUrl || "";
  if (typeof url === "string" && (url === "/v1" || url.startsWith("/v1/") || url.startsWith("/v1?"))) {
    return true;
  }
  return Boolean(typeof res?.getHeader === "function" && res.getHeader("X-API-Version"));
}

function getInsuranceLimiter(policy) {
  if (_insuranceLimiters.has(policy.cacheKey)) {
    return _insuranceLimiters.get(policy.cacheKey);
  }
  const limiter = new RateLimiterMemory({
    points: policy.points,
    duration: policy.duration,
  });
  _insuranceLimiters.set(policy.cacheKey, limiter);
  return limiter;
}

function sendRateLimitExceeded(req, res, { limitPoints, msBeforeNext }) {
  const retryAfterSec = computeResetSeconds(msBeforeNext);
  applyRateLimitHeaders(
    res,
    { limit: limitPoints, remaining: 0, resetSec: retryAfterSec },
    { force: true }
  );
  res.setHeader("Retry-After", String(retryAfterSec));

  if (isV1Request(req, res)) {
    const rlErr = new AppError("rate_limit_exceeded", "Too many requests. Please try again later.", {
      statusCode: 429,
      category: "RATE_LIMIT",
      retryable: true,
    });
    rlErr.retryAfter = retryAfterSec;
    const mapped = toV1ErrorResponse(rlErr, { requestId: req?.id ?? getContext()?.requestId ?? null });
    return res.status(mapped.statusCode).json(mapped.body);
  }

  return res.status(429).json({
    ok:      false,
    code:    "RATE_LIMIT_EXCEEDED",
    error:   "RATE_LIMIT_EXCEEDED",
    message: "Too many requests. Please try again later.",
  });
}

function sendServiceUnavailable(req, res) {
  res.setHeader("Retry-After", "30");

  if (isV1Request(req, res)) {
    const unavailErr = new AppError(
      "SERVICE_UNAVAILABLE",
      "Service temporarily unavailable. Please try again shortly.",
      { statusCode: 503, category: "UPSTREAM_FAULT", retryable: true }
    );
    unavailErr.retryAfter = 30;
    const mapped = toV1ErrorResponse(unavailErr, { requestId: req?.id ?? getContext()?.requestId ?? null });
    return res.status(mapped.statusCode).json(mapped.body);
  }

  return res.status(503).json({
    ok:      false,
    code:    "SERVICE_UNAVAILABLE",
    message: "Service temporarily unavailable. Please try again shortly.",
  });
}

async function getLimiter(policy) {
  if (_limiters.has(policy.cacheKey)) {
    return _limiters.get(policy.cacheKey);
  }

  const store = envConfig.rateLimitStore;

  let limiter;

  if (store === "redis") {
    // ── Redis store (V2 / multi-process) ──────────────────────────────────────
    const { RateLimiterRedis } = await import("rate-limiter-flexible");

    const opts = {
      storeClient: rateLimitRedisConnection,
      points:      policy.points,
      duration:    policy.duration,
      keyPrefix:   `rl:${policy.cacheKey}`,
    };

    if (policy.failPolicy === "insurance") {
      const baseInsurance = new RateLimiterMemory({
        points:   policy.points,
        duration: policy.duration,
      });
      const origConsume = baseInsurance.consume.bind(baseInsurance);
      baseInsurance.consume = async (...args) => {
        const now = Date.now();
        if (now - lastAuthOutageLog > 60_000) {
          lastAuthOutageLog = now;
          systemLogger.error({
            event: "ratelimit.auth_degraded",
            policy: policy.cacheKey,
          }, `[rateLimit:auth] Redis outage detected — operating with in-memory insurance limiter`);
        }
        return origConsume(...args);
      };
      opts.insuranceLimiter = baseInsurance;
    }

    limiter = new RateLimiterRedis(opts);
  } else {
    // ── Memory store (V1 default) ─────────────────────────────────────────────
    limiter = new RateLimiterMemory({
      points:   policy.points,
      duration: policy.duration,
    });
  }

  _limiters.set(policy.cacheKey, limiter);
  return limiter;
}

/**
 * rateLimit(policyName) → Express middleware
 *
 * @param {string} policyName - key from RATE_LIMIT_POLICIES
 * @returns Express middleware function
 */
export function rateLimit(policyName) {
  const policyConfig = RATE_LIMIT_POLICIES[policyName];

  if (!policyConfig) {
    throw new Error(
      `[rateLimit] Unknown policy "${policyName}". ` +
      `Add it to src/shared/config/rateLimitPolicies.js`
    );
  }

  const policy = { ...policyConfig, cacheKey: policyName };

  return async (req, res, next) => {
    // ── Resolve identity key ──────────────────────────────────────────────────
    let key;
    if (policy.keyBy === "user") {
      key = req.user?.id;
      if (!key) {
        // Auth middleware hasn't run or failed — pass through, let auth handle it
        return next();
      }
    } else if (policy.keyBy === "email") {
      const rawEmail = req.body?.email;
      if (typeof rawEmail !== "string" || !rawEmail.trim()) {
        // Missing or non-string email skips email limiter without sharing a bucket;
        // downstream validation and IP-based rate limiting still apply.
        return next();
      }

      if (rawEmail.length > 254) {
        if (isV1Request(req, res)) {
          const valErr = new ValidationError(
            "invalid_parameter",
            "Email exceeds maximum length of 254 characters.",
            { statusCode: 400, context: { param: "email", max: 254 } }
          );
          valErr.param = "email";
          valErr.details = { max: 254 };
          const mapped = toV1ErrorResponse(valErr, { requestId: req?.id ?? getContext()?.requestId ?? null });
          return res.status(mapped.statusCode).json(mapped.body);
        }
        return res.status(400).json({
          ok: false,
          error: "Email exceeds maximum length of 254 characters",
          message: "Email exceeds maximum length of 254 characters",
        });
      }

      const normalizedEmail = rawEmail.trim().toLowerCase();
      const hashedEmail = crypto.createHash("sha256").update(normalizedEmail).digest("hex");
      const clientIp = req.ip || req.socket?.remoteAddress || "unknown";
      key = `email_ip:${crypto.createHash("sha256").update(`${hashedEmail}:${clientIp}`).digest("hex")}`;
    } else {
      // keyBy === "ip"
      key = req.ip || req.socket?.remoteAddress || "unknown";
    }

    // ── Apply policy ──────────────────────────────────────────────────────────
    const RATE_LIMIT_TIMEOUT_MS = envConfig.rateLimitTimeoutMs;
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error("Rate limiter command timeout")), RATE_LIMIT_TIMEOUT_MS);
    });

    let activeLimiter = null;
    try {
      activeLimiter = await getLimiter(policy);
      const rlRes = await Promise.race([activeLimiter.consume(key), timeoutPromise]);

      if (rlRes && typeof rlRes === "object") {
        const limitPoints = Number.isFinite(activeLimiter?.points) ? activeLimiter.points : policy.points;
        applyRateLimitHeaders(res, {
          limit: limitPoints,
          remaining: Number.isFinite(rlRes.remainingPoints) ? rlRes.remainingPoints : 0,
          resetSec: computeResetSeconds(rlRes.msBeforeNext),
        });
      }

      return next();
    } catch (err) {
      // RateLimiterRes thrown when limit exceeded
      if (err?.msBeforeNext !== undefined) {
        const limitPoints = Number.isFinite(activeLimiter?.points) ? activeLimiter.points : policy.points;
        return sendRateLimitExceeded(req, res, { limitPoints, msBeforeNext: err.msBeforeNext });
      }

      // Infrastructure failure (Redis down, command timeout, connection refused, etc.)
      if (policy.failPolicy === "close") {
        systemLogger.error({
          event: "ratelimit.fail_closed",
          policy: policyName,
          err: err?.message,
        }, `[rateLimit:${policyName}] Redis infrastructure failure on AI route — failing closed (503)`);

        return sendServiceUnavailable(req, res);
      }

      if (policy.failPolicy === "insurance") {
        const now = Date.now();
        if (now - lastAuthOutageLog > 60_000) {
          lastAuthOutageLog = now;
          systemLogger.error({
            event: "ratelimit.auth_degraded",
            policy: policyName,
            err: err?.message,
          }, `[rateLimit:auth] Redis outage detected — operating with in-memory insurance limiter`);
        }

        const insuranceLimiter = getInsuranceLimiter(policy);
        try {
          const rlRes = await insuranceLimiter.consume(key);
          if (rlRes && typeof rlRes === "object") {
            applyRateLimitHeaders(res, {
              limit: insuranceLimiter.points,
              remaining: Number.isFinite(rlRes.remainingPoints) ? rlRes.remainingPoints : 0,
              resetSec: computeResetSeconds(rlRes.msBeforeNext),
            });
          }
          return next();
        } catch (insErr) {
          if (insErr?.msBeforeNext !== undefined) {
            return sendRateLimitExceeded(req, res, {
              limitPoints: insuranceLimiter.points,
              msBeforeNext: insErr.msBeforeNext,
            });
          }
          systemLogger.error({
            event: "ratelimit.insurance_error",
            policy: policyName,
            err: insErr?.message,
          }, `[rateLimit:${policyName}] In-memory insurance limiter error — failing closed (503)`);
          return sendServiceUnavailable(req, res);
        }
      }

      // Default fallback (e.g. read routes): log warning and fail open
      systemLogger.warn(
        { policy: policyName, err: err?.message },
        `[rateLimit:${policyName}] Infrastructure error — failing open`
      );
      return next();
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  };
}
