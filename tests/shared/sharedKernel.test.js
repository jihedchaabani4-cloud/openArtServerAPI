import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { AppError, ProviderError, ValidationError, BillingError, SystemError, InsufficientCreditsError, ReservationExpiredError, CrudServiceError, safePublicRouteError, ErrorSystem, ERROR_POLICY } from "../../src/shared/errors/index.js";
import { createLogger, runWithContext, setContext, getContext, getCleanContext, LogEvents, LogErrorCodes, baseLogger } from "../../src/shared/logger/index.js";
import { sanitizeData } from "../../src/shared/logger/redaction.js";
import { errSerializer, reqSerializer, resSerializer } from "../../src/shared/logger/serializers.js";
import {
  envConfig,
  loggingConfig,
  RATE_LIMIT_POLICIES,
  clampBulkDeleteConcurrency,
  BULK_DELETE_CONCURRENCY_DEFAULT,
  BULK_DELETE_CONCURRENCY_MIN,
  BULK_DELETE_CONCURRENCY_MAX,
  clampUseCaseWorkerConcurrency,
  USECASE_WORKER_CONCURRENCY_DEFAULT,
  USECASE_WORKER_CONCURRENCY_MIN,
  USECASE_WORKER_CONCURRENCY_MAX,
  clampFlowWorkerConcurrency,
  FLOW_WORKER_CONCURRENCY_DEFAULT,
  FLOW_WORKER_CONCURRENCY_MIN,
  FLOW_WORKER_CONCURRENCY_MAX,
  runWithConcurrency,
  getValueByPath,
  renderTextTemplate,
  inferMediaType,
  isAudioMime,
  isAudioUrl,
  normalizeAllowedMediaTypes,
  scrubSensitiveText,
  sanitizePublicError,
  V1_ERROR_TYPES,
  toV1ErrorResponse,
  encodeCursor,
  decodeCursor,
  parsePaginationParams,
  validateSchema,
  z,
  requestLogger,
  resolveRequestId,
  REQUEST_ID_REGEX,
} from "#shared";
import express from "express";
import { v1Headers } from "../../src/api/v1/middleware/v1Headers.js";
import { v1NotFoundHandler, v1ErrorHandler } from "../../src/api/v1/middleware/v1ErrorHandler.js";
import { createIdempotencyMiddleware, idempotencyMiddleware } from "../../src/api/v1/middleware/idempotency.js";
import {
  redisConnection,
  workerRedisConnection,
  rateLimitRedisConnection,
  waitForRedis,
  waitForRateLimitRedis,
  IDEMPOTENCY_KEY_REGEX,
  IDEMPOTENCY_IN_FLIGHT_TTL_SEC,
  IDEMPOTENCY_COMPLETED_TTL_SEC,
  canonicalizeJson,
  computeRequestFingerprint,
  buildIdempotencyRedisKey,
  createIdempotencyStore,
  idempotencyStore,
} from "#shared/redis";
import { isProductionEnvironment, assertSecurityConfiguredForEnvironment, assertRateLimitConfiguredForEnvironment, assetService } from "../../src/container.js";
import http from "node:http";
import app from "../../index.js";
import { _resetReadinessCacheForTest } from "../../src/api/probes/ready.js";
import { supabase } from "#shared/db/supabase.js";

// ─── Source: sharedErrors.test.js ───
{
describe("Shared Errors Hierarchy", () => {
  it("supports legacy 2-argument signature: new AppError(message, statusCode)", () => {
    const err404 = new AppError("Resource not found", 404);
    assert.equal(err404.message, "Resource not found");
    assert.equal(err404.statusCode, 404);
    assert.equal(err404.status, "fail");
    assert.equal(err404.isOperational, true);
    assert.equal(err404.code, "NOT_FOUND");
    assert.equal(err404.category, "USER_FAULT");

    const err500 = new AppError("Internal crash", 500);
    assert.equal(err500.statusCode, 500);
    assert.equal(err500.status, "error");
    assert.equal(err500.category, "SERVER_FAULT");
  });

  it("supports modern 3-argument signature: new AppError(code, message, options)", () => {
    const err = new AppError("CUSTOM_CODE", "Something failed", {
      statusCode: 422,
      category: "USER_FAULT",
      retryable: true,
      billingAction: "ROLLBACK",
      context: { foo: "bar" },
    });

    assert.equal(err.code, "CUSTOM_CODE");
    assert.equal(err.message, "Something failed");
    assert.equal(err.statusCode, 422);
    assert.equal(err.status, "fail");
    assert.equal(err.retryable, true);
    assert.equal(err.billingAction, "ROLLBACK");
    assert.deepEqual(err.context, { foo: "bar" });
  });

  it("subclasses inherit correct categories and status codes", () => {
    const valErr = new ValidationError("INVALID_FIELD", "Missing email");
    assert.equal(valErr.statusCode, 400);
    assert.equal(valErr.category, "USER_FAULT");

    const provErr = new ProviderError("UPSTREAM_FAIL", "Fal AI timeout");
    assert.equal(provErr.category, "UPSTREAM_FAULT");

    const creditErr = new InsufficientCreditsError(10, 2);
    assert.equal(creditErr.code, "INSUFFICIENT_CREDITS");
    assert.equal(creditErr.statusCode, 402);
    assert.equal(creditErr.category, "BILLING_FAULT");
    assert.equal(creditErr.required, 10);
    assert.equal(creditErr.available, 2);

    const expiredErr = new ReservationExpiredError("res-123");
    assert.equal(expiredErr.code, "RESERVATION_EXPIRED");
    assert.equal(expiredErr.statusCode, 409);
    assert.equal(expiredErr.reservationId, "res-123");
  });

  it("CrudServiceError initializes correctly", () => {
    const err = new CrudServiceError("Failed to update entity", {
      statusCode: 404,
      errorCode: "ENTITY_NOT_FOUND",
      entityId: "123",
    });
    assert.equal(err.name, "CrudServiceError");
    assert.equal(err.statusCode, 404);
    assert.equal(err.errorCode, "ENTITY_NOT_FOUND");
    assert.equal(err.entityId, "123");
  });

  it("safePublicRouteError masks 5xx and preserves 4xx contracts", () => {
    const err500 = new Error("Database connection leak on 10.0.0.1:5432");
    const masked = safePublicRouteError(err500);
    assert.equal(masked.statusCode, 500);
    assert.equal(masked.errorCode, "INTERNAL_ERROR");
    assert.equal(masked.publicMessage, "Internal server error");

    const err404 = new AppError("Item not found", 404);
    const pass404 = safePublicRouteError(err404);
    assert.equal(pass404.statusCode, 404);
    assert.equal(pass404.errorCode, "NOT_FOUND");
    assert.equal(pass404.publicMessage, "Item not found");

    const errCustom = { statusCode: 402, errorCode: "INSUFFICIENT_CREDITS", message: "Need credits" };
    const passCustom = safePublicRouteError(errCustom);
    assert.equal(passCustom.statusCode, 402);
    assert.equal(passCustom.errorCode, "INSUFFICIENT_CREDITS");
    assert.equal(passCustom.publicMessage, "Need credits");
  });

  it("ErrorSystem processes errors into user and system reports according to policy", () => {
    const appErr = new InsufficientCreditsError(20, 5);
    const processed = ErrorSystem.process(appErr, { nodeId: "node-1", runId: "run-99" });

    assert.equal(processed.user.code, "INSUFFICIENT_CREDITS");
    assert.equal(processed.user.statusCode, 402);
    assert.equal(processed.user.category, "BILLING_FAULT");
    assert.equal(processed.user.nodeId, "node-1");
    assert.equal(processed.system.traceId, "run-99");
    assert.equal(processed.actions.billingAction, "NONE");
    assert.equal(processed.actions.shouldRefund, false);
  });
});
}

// ─── Source: sharedLogger.test.js ───
{
describe("Shared Logger Infrastructure", () => {
  it("creates a module-scoped logger", () => {
    const log = createLogger("test_module");
    assert.equal(typeof log.info, "function");
    assert.equal(typeof log.error, "function");
    assert.equal(typeof log.debug, "function");
    assert.equal(typeof log.warn, "function");
    assert.equal(typeof log.child, "function");
  });

  it("propagates context via AsyncLocalStorage runWithContext & setContext", () => {
    assert.equal(getContext(), undefined);

    runWithContext({ requestId: "req-123", userId: "user-abc" }, () => {
      const ctx = getContext();
      assert.equal(ctx.requestId, "req-123");
      assert.equal(ctx.userId, "user-abc");

      setContext({ operation: "generate_image" });
      const enriched = getContext();
      assert.equal(enriched.operation, "generate_image");

      const clean = getCleanContext();
      assert.deepEqual(clean, {
        requestId: "req-123",
        userId: "user-abc",
        operation: "generate_image",
      });
    });

    assert.equal(getContext(), undefined);
  });

  it("redacts sensitive fields in sanitizeData", () => {
    const raw = {
      password: "pass",
      apiKey: "key",
      regularField: "hello",
      nested: {
        token: "tok",
        name: "test",
      },
    };

    const sanitized = sanitizeData(raw);
    assert.equal(sanitized.password, "[REDACTED]");
    assert.equal(sanitized.apiKey, "[REDACTED]");
    assert.equal(sanitized.regularField, "hello");
    assert.equal(sanitized.nested.token, "[REDACTED]");
    assert.equal(sanitized.nested.name, "test");
  });

  it("serializers format error, req, and res safely", () => {
    const err = new Error("Boom");
    err.code = "CRASH";
    const serializedErr = errSerializer(err);
    assert.equal(serializedErr.message, "Boom");
    assert.equal(serializedErr.code, "CRASH");

    const req = {
      method: "POST",
      url: "/api/test",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
      },
    };
    const serializedReq = reqSerializer(req);
    assert.equal(serializedReq.method, "POST");
    assert.equal(serializedReq.headers.authorization, "[REDACTED]");
    assert.equal(serializedReq.headers["content-type"], "application/json");

    const res = { statusCode: 201 };
    const serializedRes = resSerializer(res);
    assert.equal(serializedRes.statusCode, 201);
  });

  it("LogEvents and LogErrorCodes are immutable taxonomies", () => {
    assert.ok(Object.isFrozen(LogEvents));
    assert.ok(Object.isFrozen(LogErrorCodes));
    assert.equal(LogEvents.HTTP_REQUEST_STARTED, "http.request.started");
    assert.equal(LogErrorCodes.VALIDATION_INVALID_INPUT, "VALIDATION_INVALID_INPUT");
  });
});
}

// ─── Source: sharedRedisAndConfig.test.js ───
{
describe("Shared Redis & Config Kernel", () => {
  it("resolves through #shared alias successfully", () => {
    assert.ok(envConfig);
    assert.ok(loggingConfig);
    assert.equal(typeof createLogger, "function");
    assert.equal(typeof AppError, "function");
  });

  it("provides clean environment config flags", () => {
    assert.equal(typeof envConfig.isProduction, "boolean");
    assert.equal(typeof envConfig.isTest, "boolean");
    assert.equal(typeof envConfig.isDevelopment, "boolean");
    assert.equal(typeof envConfig.level, "string");
  });

  it("exports Redis connection singletons with lazyConnect: true and without domain-specific keys", async () => {
    assert.ok(redisConnection);
    assert.ok(workerRedisConnection);
    assert.ok(rateLimitRedisConnection);
    assert.equal(redisConnection.options?.lazyConnect, true, "redisConnection must use lazyConnect: true");
    assert.equal(workerRedisConnection.options?.lazyConnect, true, "workerRedisConnection must use lazyConnect: true");
    assert.equal(rateLimitRedisConnection.options?.lazyConnect, true, "rateLimitRedisConnection must use lazyConnect: true");

    const ready = await waitForRateLimitRedis(100);
    assert.equal(ready, true); // in test environment, resolves immediately to true
  });

  it("parses and clamps USECASE_WORKER_CONCURRENCY into [1, 20] with default 6", () => {
    const orig = process.env.USECASE_WORKER_CONCURRENCY;
    try {
      assert.equal(USECASE_WORKER_CONCURRENCY_DEFAULT, 6);
      assert.equal(USECASE_WORKER_CONCURRENCY_MIN, 1);
      assert.equal(USECASE_WORKER_CONCURRENCY_MAX, 20);

      assert.equal(clampUseCaseWorkerConcurrency(undefined), 6);
      assert.equal(clampUseCaseWorkerConcurrency(""), 6);
      assert.equal(clampUseCaseWorkerConcurrency("abc"), 6);
      assert.equal(clampUseCaseWorkerConcurrency(0), 1);
      assert.equal(clampUseCaseWorkerConcurrency(-3), 1);
      assert.equal(clampUseCaseWorkerConcurrency(7), 7);
      assert.equal(clampUseCaseWorkerConcurrency(99), 20);

      delete process.env.USECASE_WORKER_CONCURRENCY;
      assert.equal(envConfig.useCaseWorkerConcurrency, 6);

      process.env.USECASE_WORKER_CONCURRENCY = "12";
      assert.equal(envConfig.useCaseWorkerConcurrency, 12);

      process.env.USECASE_WORKER_CONCURRENCY = "50";
      assert.equal(envConfig.useCaseWorkerConcurrency, 20);
    } finally {
      if (orig === undefined) {
        delete process.env.USECASE_WORKER_CONCURRENCY;
      } else {
        process.env.USECASE_WORKER_CONCURRENCY = orig;
      }
    }
  });

  it("parses and clamps FLOW_WORKER_CONCURRENCY into [3, 6] with default 4 (Rule R3)", () => {
    const orig = process.env.FLOW_WORKER_CONCURRENCY;
    try {
      assert.equal(FLOW_WORKER_CONCURRENCY_DEFAULT, 4);
      assert.equal(FLOW_WORKER_CONCURRENCY_MIN, 3);
      assert.equal(FLOW_WORKER_CONCURRENCY_MAX, 6);

      assert.equal(clampFlowWorkerConcurrency(undefined), 4);
      assert.equal(clampFlowWorkerConcurrency(null), 4);
      assert.equal(clampFlowWorkerConcurrency(""), 4);
      assert.equal(clampFlowWorkerConcurrency("   "), 4);
      assert.equal(clampFlowWorkerConcurrency("abc"), 4);
      assert.equal(clampFlowWorkerConcurrency(true), 4);
      assert.equal(clampFlowWorkerConcurrency(NaN), 4);
      assert.equal(clampFlowWorkerConcurrency(Infinity), 4);
      assert.equal(clampFlowWorkerConcurrency(0), 3);
      assert.equal(clampFlowWorkerConcurrency(2), 3);
      assert.equal(clampFlowWorkerConcurrency(3), 3);
      assert.equal(clampFlowWorkerConcurrency(5), 5);
      assert.equal(clampFlowWorkerConcurrency("5"), 5);
      assert.equal(clampFlowWorkerConcurrency(6), 6);
      assert.equal(clampFlowWorkerConcurrency(99), 6);

      delete process.env.FLOW_WORKER_CONCURRENCY;
      assert.equal(envConfig.flowWorkerConcurrency, 4);

      process.env.FLOW_WORKER_CONCURRENCY = "1";
      assert.equal(envConfig.flowWorkerConcurrency, 3);

      process.env.FLOW_WORKER_CONCURRENCY = "5";
      assert.equal(envConfig.flowWorkerConcurrency, 5);

      process.env.FLOW_WORKER_CONCURRENCY = "12";
      assert.equal(envConfig.flowWorkerConcurrency, 6);
    } finally {
      if (orig === undefined) {
        delete process.env.FLOW_WORKER_CONCURRENCY;
      } else {
        process.env.FLOW_WORKER_CONCURRENCY = orig;
      }
    }
  });

  it("exposes pure shared utilities (getValueByPath, renderTextTemplate, inferMediaType, sanitizePublicError)", () => {
    const obj = { items: [{ user_name: "Ada", displayName: "Lovelace" }] };
    assert.equal(getValueByPath(obj, "items[0].userName"), "Ada");
    assert.equal(getValueByPath(obj, "items[0].display_name"), "Lovelace");
    assert.equal(getValueByPath(obj, "__proto__.polluted"), undefined);
    assert.equal(getValueByPath(obj, "constructor.prototype"), undefined);

    const rendered = renderTextTemplate(
      "Hello {{name}}{{#tag}} [{{tag}}]{{/tag}}{{^tag}} [none]{{/tag}}",
      { name: "Ada" },
      { defaults: { tag: "" } }
    );
    assert.equal(rendered.text, "Hello Ada [none]");
    assert.throws(
      () => renderTextTemplate(123),
      (err) => err instanceof ValidationError && err.code === "TEMPLATE_VALIDATION_ERROR"
    );

    assert.equal(inferMediaType({ url: "https://cdn.example.com/clip.mp4" }), "video");
    assert.equal(inferMediaType({ url: "https://cdn.example.com/photo.png" }), "image");
    assert.deepEqual(normalizeAllowedMediaTypes(["IMAGE", " Video ", "image"]), new Set(["image", "video"]));

    // Multimodal audio URL/MIME detection without regressing image/video detection
    for (const ext of ["mp3", "wav", "m4a", "ogg", "flac", "aac", "opus", "weba"]) {
      const audioUrl = `https://cdn.example.com/tracks/sample.${ext}?token=abc`;
      assert.equal(inferMediaType({ url: audioUrl }), "audio", `Expected .${ext} URL to infer "audio"`);
      assert.equal(isAudioUrl(audioUrl), true, `Expected isAudioUrl true for .${ext}`);
    }
    for (const mime of ["audio/mpeg", "audio/wav", "audio/x-wav", "audio/mp4", "audio/x-m4a", "audio/ogg", "audio/flac"]) {
      assert.equal(inferMediaType({ mimeType: mime }), "audio", `Expected MIME ${mime} to infer "audio"`);
      assert.equal(isAudioMime(mime), true, `Expected isAudioMime true for ${mime}`);
    }
    assert.equal(inferMediaType({ url: "data:audio/wav;base64,UklGRg==" }), "audio");
    assert.equal(isAudioUrl("data:audio/mpeg;base64,SUQz"), true);
    assert.equal(inferMediaType({ stepId: "audio_generation" }), "audio");
    assert.equal(inferMediaType({ media_type: "audio" }), "audio");
    assert.equal(isAudioUrl("https://cdn.example.com/clip.mp4"), false);
    assert.equal(isAudioUrl("https://cdn.example.com/photo.webp"), false);
    assert.equal(isAudioMime("video/mp4"), false);
    assert.equal(isAudioMime("image/png"), false);
    assert.equal(inferMediaType({ url: "https://cdn.example.com/clip.webm?v=1" }), "video");
    assert.equal(inferMediaType({ mimeType: "video/quicktime" }), "video");
    assert.equal(inferMediaType({ mimeType: "image/avif" }), "image");
    assert.deepEqual(normalizeAllowedMediaTypes(["IMAGE", " Video ", "AUDIO"]), new Set(["image", "video", "audio"]));

    assert.ok(!/wavespeed|https|SELECT/i.test(scrubSensitiveText("wavespeed error at https://api.wavespeed.ai/v1 SELECT * FROM media")));
    const sanitized = sanitizePublicError(new ProviderError("UPSTREAM_FAIL", "wavespeed 502 from https://internal.host/v1"));
    assert.equal(sanitized.category, "UPSTREAM_FAULT");
    assert.equal(sanitized.statusCode, 502);
    assert.ok(!/wavespeed|https|credit|refund/i.test(sanitized.userMessage));
  });

  it("parses and clamps BULK_DELETE_CONCURRENCY into [1, 15] with default 10", () => {
    const orig = process.env.BULK_DELETE_CONCURRENCY;
    try {
      assert.equal(BULK_DELETE_CONCURRENCY_DEFAULT, 10);
      assert.equal(BULK_DELETE_CONCURRENCY_MIN, 1);
      assert.equal(BULK_DELETE_CONCURRENCY_MAX, 15);

      // Direct clamp helper checks
      assert.equal(clampBulkDeleteConcurrency(undefined), 10);
      assert.equal(clampBulkDeleteConcurrency(null), 10);
      assert.equal(clampBulkDeleteConcurrency(""), 10);
      assert.equal(clampBulkDeleteConcurrency("   "), 10);
      assert.equal(clampBulkDeleteConcurrency("not-a-number"), 10);
      assert.equal(clampBulkDeleteConcurrency(NaN), 10);
      assert.equal(clampBulkDeleteConcurrency(Infinity), 10);
      assert.equal(clampBulkDeleteConcurrency(true), 10);
      assert.equal(clampBulkDeleteConcurrency(0), 1);
      assert.equal(clampBulkDeleteConcurrency(-5), 1);
      assert.equal(clampBulkDeleteConcurrency("0"), 1);
      assert.equal(clampBulkDeleteConcurrency("-5"), 1);
      assert.equal(clampBulkDeleteConcurrency(1), 1);
      assert.equal(clampBulkDeleteConcurrency(12), 12);
      assert.equal(clampBulkDeleteConcurrency("12"), 12);
      assert.equal(clampBulkDeleteConcurrency(15), 15);
      assert.equal(clampBulkDeleteConcurrency(50), 15);
      assert.equal(clampBulkDeleteConcurrency("50"), 15);

      // Dynamic envConfig.bulkDeleteConcurrency getter checks
      delete process.env.BULK_DELETE_CONCURRENCY;
      assert.equal(envConfig.bulkDeleteConcurrency, 10);

      process.env.BULK_DELETE_CONCURRENCY = "";
      assert.equal(envConfig.bulkDeleteConcurrency, 10);

      process.env.BULK_DELETE_CONCURRENCY = "invalid";
      assert.equal(envConfig.bulkDeleteConcurrency, 10);

      process.env.BULK_DELETE_CONCURRENCY = "0";
      assert.equal(envConfig.bulkDeleteConcurrency, 1);

      process.env.BULK_DELETE_CONCURRENCY = "-5";
      assert.equal(envConfig.bulkDeleteConcurrency, 1);

      process.env.BULK_DELETE_CONCURRENCY = "12";
      assert.equal(envConfig.bulkDeleteConcurrency, 12);

      process.env.BULK_DELETE_CONCURRENCY = "50";
      assert.equal(envConfig.bulkDeleteConcurrency, 15);
    } finally {
      if (orig === undefined) {
        delete process.env.BULK_DELETE_CONCURRENCY;
      } else {
        process.env.BULK_DELETE_CONCURRENCY = orig;
      }
    }
  });

  it("defines bulkDelete rate limit policy at 30 req / 60s per user (fail-open)", () => {
    assert.deepEqual(RATE_LIMIT_POLICIES.bulkDelete, {
      points: 30,
      duration: 60,
      keyBy: "user",
      failPolicy: "open",
    });
  });

  it("runWithConcurrency strictly bounds max in-flight workers across 1, 10, 15, and clamped <1 / >15", async () => {
    const cases = [
      { input: 1, expectedCap: 1, totalItems: 6 },
      { input: 0, expectedCap: 1, totalItems: 6 },
      { input: -5, expectedCap: 1, totalItems: 6 },
      { input: 10, expectedCap: 10, totalItems: 25 },
      { input: 15, expectedCap: 15, totalItems: 35 },
      { input: 50, expectedCap: 15, totalItems: 35 },
    ];

    for (const { input, expectedCap, totalItems } of cases) {
      let inFlight = 0;
      let maxInFlight = 0;
      const items = Array.from({ length: totalItems }, (_, i) => i + 1);

      const results = await runWithConcurrency(
        items,
        async (item) => {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight -= 1;
          return item * 2;
        },
        { concurrency: input }
      );

      assert.deepEqual(
        results,
        items.map((n) => n * 2),
        `Result order must match input order for concurrency=${input}`
      );
      assert.equal(inFlight, 0);
      assert.ok(
        maxInFlight <= expectedCap,
        `maxInFlight (${maxInFlight}) exceeded cap (${expectedCap}) for concurrency=${input}`
      );
      assert.equal(
        maxInFlight,
        Math.min(expectedCap, totalItems),
        `Pool should utilize full bounded concurrency (${expectedCap}) for concurrency=${input}`
      );
    }

    // Empty list returns empty array immediately
    assert.deepEqual(await runWithConcurrency([], async () => 1, { concurrency: 5 }), []);

    // Propagates errors and stops launching remaining queued items
    let started = 0;
    await assert.rejects(
      () =>
        runWithConcurrency(
          [1, 2, 3, 4, 5, 6],
          async (item) => {
            started += 1;
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (item === 2) throw new Error("boom-item-2");
            return item;
          },
          { concurrency: 1 }
        ),
      /boom-item-2/
    );
    assert.equal(started, 2, "Must stop picking up new items after first error");
  });
});
}

// ─── Source: envFailSafeBoundary.test.js ───
{
describe("RC1.2-S2 — NODE_ENV and Rate Limit Fail-Safe Boundary Tests", () => {
  let origEnv;

  after(async () => {
    await Promise.allSettled([
      rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect()),
      redisConnection?.quit().catch(() => redisConnection?.disconnect()),
      workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect()),
    ]);
  });

  beforeEach(() => {
    origEnv = { ...process.env };
  });

  afterEach(() => {
    process.env = origEnv;
  });

  describe("1. Inverted NODE_ENV Default (Fail-Safe Production Mode)", () => {
    it("TEST 1: unset NODE_ENV is treated as production mode", () => {
      delete process.env.NODE_ENV;
      assert.equal(isProductionEnvironment(), true);
    });

    it("TEST 2: arbitrary non-development/test NODE_ENV (e.g. 'staging', 'production') is treated as production mode", () => {
      process.env.NODE_ENV = "staging";
      assert.equal(isProductionEnvironment(), true);

      process.env.NODE_ENV = "production";
      assert.equal(isProductionEnvironment(), true);
    });

    it("TEST 3: NODE_ENV='development' is treated as non-production", () => {
      process.env.NODE_ENV = "development";
      assert.equal(isProductionEnvironment(), false);
    });

    it("TEST 4: NODE_ENV='test' is treated as non-production", () => {
      process.env.NODE_ENV = "test";
      assert.equal(isProductionEnvironment(), false);
    });
  });

  describe("2. Security Boot Assertions with Inverted Default", () => {
    it("TEST 5: unset NODE_ENV refuses boot if INTERNAL_SECRET is missing or < 32 chars", () => {
      delete process.env.NODE_ENV;
      delete process.env.INTERNAL_SECRET;

      assert.throws(
        () => assertSecurityConfiguredForEnvironment(),
        /INTERNAL_SECRET is required in production mode/
      );

      process.env.INTERNAL_SECRET = "too-short";
      assert.throws(
        () => assertSecurityConfiguredForEnvironment(),
        /at least 32 characters/
      );
    });

    it("TEST 7: NODE_ENV='development' allows boot with missing secrets", () => {
      process.env.NODE_ENV = "development";
      delete process.env.INTERNAL_SECRET;

      assert.doesNotThrow(() => assertSecurityConfiguredForEnvironment());
    });
  });

  describe("3. RATE_LIMIT_STORE Fail-Safe Enforcement", () => {
    it("TEST 8: in production mode, unset RATE_LIMIT_STORE throws at boot", () => {
      process.env.NODE_ENV = "production";
      delete process.env.RATE_LIMIT_STORE;
      delete process.env.ALLOW_IN_MEMORY_RATE_LIMIT;

      assert.throws(
        () => assertRateLimitConfiguredForEnvironment(),
        /RATE_LIMIT_STORE must be set to 'redis' in production mode/
      );
    });

    it("TEST 9: in production mode, RATE_LIMIT_STORE='memory' without escape hatch throws at boot", () => {
      delete process.env.NODE_ENV; // unset => production
      process.env.RATE_LIMIT_STORE = "memory";
      delete process.env.ALLOW_IN_MEMORY_RATE_LIMIT;

      assert.throws(
        () => assertRateLimitConfiguredForEnvironment(),
        /RATE_LIMIT_STORE must be set to 'redis' in production mode/
      );
    });

    it("TEST 10: in production mode, RATE_LIMIT_STORE='redis' passes boot cleanly", () => {
      process.env.NODE_ENV = "production";
      process.env.RATE_LIMIT_STORE = "redis";
      delete process.env.ALLOW_IN_MEMORY_RATE_LIMIT;

      assert.doesNotThrow(() => assertRateLimitConfiguredForEnvironment());
    });

    it("TEST 11: in production mode, RATE_LIMIT_STORE='memory' with ALLOW_IN_MEMORY_RATE_LIMIT='true' logs warning and boots", () => {
      delete process.env.NODE_ENV; // unset => production
      process.env.RATE_LIMIT_STORE = "memory";
      process.env.ALLOW_IN_MEMORY_RATE_LIMIT = "true";

      let warned = false;
      const logger = {
        warn(payload, message) {
          warned = payload?.event === "security.rate_limit_memory_warning"
            && typeof message === "string"
            && message.includes("CRITICAL SECURITY WARNING");
        },
      };

      assert.doesNotThrow(() => assertRateLimitConfiguredForEnvironment(logger));
      assert.equal(warned, true, "Loud structured warning must be logged when memory rate limit escape is active");
    });

    it("TEST 12: in development mode, memory rate limit store boots without warning or error", () => {
      process.env.NODE_ENV = "development";
      delete process.env.RATE_LIMIT_STORE;
      delete process.env.ALLOW_IN_MEMORY_RATE_LIMIT;

      assert.doesNotThrow(() => assertRateLimitConfiguredForEnvironment());
    });
  });
});
}

// ─── Source: globalErrorHandlerMaskingBoundary.test.js ───
{
describe("Boundary — global error handler never leaks internal 5xx messages", () => {
    let server;
    let baseUrl;
    let origGetUser;
    let origUpdateAssetV1;

    before(async () => {
        origUpdateAssetV1 = assetService.updateAssetV1;
        origGetUser = supabase?.auth?.getUser;
        if (supabase?.auth) {
            supabase.auth.getUser = async (token) => {
                if (token) {
                    return { data: { user: { id: token } }, error: null };
                }
                return { data: { user: null }, error: new Error("Invalid token") };
            };
        }

        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
    });

    afterEach(() => {
        assetService.updateAssetV1 = origUpdateAssetV1;
    });

    after(async () => {
        assetService.updateAssetV1 = origUpdateAssetV1;
        if (supabase?.auth && origGetUser) {
            supabase.auth.getUser = origGetUser;
        }
        try {
            await redisConnection?.quit().catch(() => redisConnection?.disconnect());
            await workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect());
        } catch {}
        if (server) {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    it("masks an unexpected 5xx passed through next(err): no internal message, generic code", async () => {
        const LEAK_EVIDENCE = 'connect ECONNREFUSED 10.0.0.4:5432 secret-key="sk-internal-77"';
        assetService.updateAssetV1 = async () => {
            throw Object.assign(new Error(LEAK_EVIDENCE), { statusCode: 502 });
        };
        const res = await fetch(`${baseUrl}/v1/assets/asset-neutral-1`, {
            method: "PATCH",
            headers: { "authorization": "Bearer test-valid-user-x", "content-type": "application/json" },
            body: JSON.stringify({ folder_id: null }),
        });
        assert.equal(res.status, 502);
        const body = await res.json();
        assert.equal(body.error?.type, "upstream_error");
        assert.equal(body.error?.code, "internal_server_error");
        assert.equal(body.error?.message, "Internal server error");
        assert.equal(body.error?.retryable, false);
        const serialized = JSON.stringify(body);
        assert.ok(!serialized.includes("ECONNREFUSED"), "internal connection details leaked");
        assert.ok(!serialized.includes("sk-internal-77"), "secret-like value leaked");
    });

    it("preserves the public 4xx contract through next(err): message and code stay visible", async () => {
        assetService.updateAssetV1 = async () => {
            throw Object.assign(new Error("Asset not found."), {
                statusCode: 404,
                code: "NOT_FOUND",
            });
        };
        const res = await fetch(`${baseUrl}/v1/assets/asset-neutral-1`, {
            method: "PATCH",
            headers: { "authorization": "Bearer test-valid-user-x", "content-type": "application/json" },
            body: JSON.stringify({ folder_id: null }),
        });
        assert.equal(res.status, 404);
        const body = await res.json();
        assert.equal(body.error?.type, "not_found_error");
        assert.equal(body.error?.code, "not_found");
        assert.match(body.error?.message, /not found/i);
    });

    it("preserves the intentional 503 retry contract (message + Retry-After) with a public code", async () => {
        assetService.updateAssetV1 = async () => {
            throw Object.assign(
                new Error("Server upload capacity temporarily exceeded. Please retry shortly."),
                { statusCode: 503, code: "SERVICE_UNAVAILABLE", retryAfter: 5 }
            );
        };
        const res = await fetch(`${baseUrl}/v1/assets/asset-neutral-1`, {
            method: "PATCH",
            headers: { "authorization": "Bearer test-valid-user-x", "content-type": "application/json" },
            body: JSON.stringify({ folder_id: null }),
        });
        assert.equal(res.status, 503);
        assert.equal(res.headers.get("retry-after"), "5");
        const body = await res.json();
        assert.equal(body.error?.type, "upstream_error");
        assert.equal(body.error?.code, "service_unavailable");
        assert.equal(body.error?.retryable, true);
        assert.match(body.error?.message, /retry shortly/i);
    });
});
}

// ─── Source: readyProbeAndRedisWait.test.js ───
{
describe("P2-1 — /ready Probe (RATE_LIMIT_STORE modes) & waitForRedis startup readiness", () => {
    let server;
    let baseUrl;
    let origRateLimitStore;

    before(async () => {
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
    });

    beforeEach(() => {
        _resetReadinessCacheForTest();
        origRateLimitStore = process.env.RATE_LIMIT_STORE;
    });

    afterEach(() => {
        _resetReadinessCacheForTest();
        if (origRateLimitStore === undefined) {
            delete process.env.RATE_LIMIT_STORE;
        } else {
            process.env.RATE_LIMIT_STORE = origRateLimitStore;
        }
    });

    after(async () => {
        if (server) {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    it("GET /ready returns 200 in memory mode even when rateLimitRedisConnection is disconnected ('wait'/'close')", async () => {
        process.env.RATE_LIMIT_STORE = "memory";

        const origRLStatus = rateLimitRedisConnection.status;
        const origQStatus = redisConnection.status;
        const origRLPing = rateLimitRedisConnection.ping;
        const origQPing = redisConnection.ping;

        let rateLimitPingCalls = 0;
        let queuePingCalls = 0;

        rateLimitRedisConnection.ping = async () => {
            rateLimitPingCalls += 1;
            throw new Error("rateLimitRedisConnection.ping must not be called in memory mode");
        };
        redisConnection.status = "ready";
        redisConnection.ping = async () => {
            queuePingCalls += 1;
            return "PONG";
        };

        try {
            for (const disconnectedStatus of ["wait", "close"]) {
                _resetReadinessCacheForTest();
                rateLimitRedisConnection.status = disconnectedStatus;

                const res = await fetch(`${baseUrl}/ready`);
                assert.equal(res.status, 200, `Expected 200 in memory mode when rateLimitRedis status=${disconnectedStatus}`);
                const body = await res.json();
                assert.deepEqual(body, { ready: true });
                assert.equal("rateLimitReady" in body, false, "Response must not expose rateLimitReady");
            }
            assert.equal(rateLimitPingCalls, 0, "rateLimitRedisConnection.ping must never be invoked in memory mode");
            assert.equal(queuePingCalls, 2, "queue redisConnection.ping must be invoked for each uncached probe");
        } finally {
            rateLimitRedisConnection.status = origRLStatus;
            redisConnection.status = origQStatus;
            rateLimitRedisConnection.ping = origRLPing;
            redisConnection.ping = origQPing;
        }
    });

    it("GET /ready returns 503 in memory mode when queue redisConnection is not ready (without reporting rateLimitReady)", async () => {
        process.env.RATE_LIMIT_STORE = "memory";

        const origRLStatus = rateLimitRedisConnection.status;
        const origQStatus = redisConnection.status;

        rateLimitRedisConnection.status = "wait";
        redisConnection.status = "connecting";

        try {
            const res = await fetch(`${baseUrl}/ready`);
            assert.equal(res.status, 503);
            const body = await res.json();
            assert.deepEqual(body, { ready: false });
            assert.equal("rateLimitReady" in body, false);
        } finally {
            rateLimitRedisConnection.status = origRLStatus;
            redisConnection.status = origQStatus;
        }
    });

    it("GET /ready in redis mode returns 503 when rateLimitRedisConnection is down and 200 when both are ready", async () => {
        process.env.RATE_LIMIT_STORE = "redis";

        const origRLStatus = rateLimitRedisConnection.status;
        const origQStatus = redisConnection.status;
        const origRLPing = rateLimitRedisConnection.ping;
        const origQPing = redisConnection.ping;

        let rateLimitPingCalls = 0;
        let queuePingCalls = 0;

        rateLimitRedisConnection.ping = async () => {
            rateLimitPingCalls += 1;
            return "PONG";
        };
        redisConnection.ping = async () => {
            queuePingCalls += 1;
            return "PONG";
        };

        try {
            // Down rate-limit Redis -> 503 even if queue Redis is ready
            rateLimitRedisConnection.status = "close";
            redisConnection.status = "ready";

            const downRes = await fetch(`${baseUrl}/ready`);
            assert.equal(downRes.status, 503);
            assert.deepEqual(await downRes.json(), { ready: false });
            assert.equal(rateLimitPingCalls, 0);

            // Both ready -> 200 and both pinged
            _resetReadinessCacheForTest();
            rateLimitRedisConnection.status = "ready";
            redisConnection.status = "ready";

            const upRes = await fetch(`${baseUrl}/ready`);
            assert.equal(upRes.status, 200);
            assert.deepEqual(await upRes.json(), { ready: true });
            assert.equal(rateLimitPingCalls, 1);
            assert.equal(queuePingCalls, 1);
        } finally {
            rateLimitRedisConnection.status = origRLStatus;
            redisConnection.status = origQStatus;
            rateLimitRedisConnection.ping = origRLPing;
            redisConnection.ping = origQPing;
        }
    });

    it("waitForRedis resolves fast when ready and times out cleanly without throwing", async () => {
        // Default singleton in test env resolves true immediately
        assert.equal(typeof waitForRedis, "function");
        assert.equal(await waitForRedis(100), true);

        // Already-ready connection resolves immediately
        const readyConn = new EventEmitter();
        readyConn.status = "ready";
        const t0 = Date.now();
        assert.equal(await waitForRedis(500, readyConn), true);
        assert.ok(Date.now() - t0 < 100, "Already-ready connection must resolve immediately");

        // Connecting -> emits 'ready' quickly -> resolves true and cleans up listeners
        const fastConn = new EventEmitter();
        fastConn.status = "connecting";
        const t1 = Date.now();
        setTimeout(() => {
            fastConn.status = "ready";
            fastConn.emit("ready");
        }, 15);
        assert.equal(await waitForRedis(500, fastConn), true);
        assert.ok(Date.now() - t1 < 250, "Must resolve promptly on ready event");
        assert.equal(fastConn.listenerCount("ready"), 0, "Must clean up ready listener");
        assert.equal(fastConn.listenerCount("error"), 0, "Must clean up error listener");

        // Unreachable connection in 'wait' state with failing connect() -> times out cleanly to false without throwing
        const slowConn = new EventEmitter();
        slowConn.status = "wait";
        let connectCalls = 0;
        slowConn.connect = async () => {
            connectCalls += 1;
            slowConn.emit("error", new Error("ECONNREFUSED"));
            throw new Error("ECONNREFUSED");
        };
        const t2 = Date.now();
        const timedOutResult = await waitForRedis(40, slowConn);
        const elapsed = Date.now() - t2;
        assert.equal(timedOutResult, false, "Must resolve false on timeout");
        assert.equal(connectCalls, 1, "Must attempt connect() when status is wait");
        assert.ok(elapsed >= 30 && elapsed < 400, `Expected bounded timeout near 40ms, got ${elapsed}ms`);
        assert.equal(slowConn.listenerCount("ready"), 0, "Must clean up ready listener on timeout");
        assert.equal(slowConn.listenerCount("error"), 0, "Must clean up error listener on timeout");
    });
});
}

// ─── T2: Shared v1 Kernel & Edge /v1 Middleware Tests ───
{
describe("T2 — Shared v1 Kernel (apiVersion, X-Request-Id, v1ErrorMapper, cursor, validateSchema) & Edge /v1 Middleware", () => {
  describe("1. envConfig.apiVersion", () => {
    it("defaults to 2026-12-01 and honors API_VERSION override", () => {
      const orig = process.env.API_VERSION;
      try {
        delete process.env.API_VERSION;
        assert.equal(envConfig.apiVersion, "2026-12-01");

        process.env.API_VERSION = "2027-01-15";
        assert.equal(envConfig.apiVersion, "2027-01-15");
      } finally {
        if (orig === undefined) delete process.env.API_VERSION;
        else process.env.API_VERSION = orig;
      }
    });
  });

  describe("2. X-Request-Id validation in requestLogger", () => {
    it("accepts valid X-Request-Id matching /^[A-Za-z0-9._-]{1,128}$/ and echoes it", () => {
      const max128 = "a".repeat(128);
      for (const validId of ["a", "req_123-abc.XYZ", max128]) {
        assert.equal(resolveRequestId(validId), validId);
        assert.match(validId, REQUEST_ID_REGEX);
      }

      const headers = {};
      const req = {
        method: "GET",
        url: "/v1/projects",
        originalUrl: "/v1/projects",
        headers: { "x-request-id": "client_trace-01.abc" },
      };
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        setHeader(k, v) { headers[k.toLowerCase()] = v; },
      });

      let observedCtxId = null;
      requestLogger()(req, res, () => {
        observedCtxId = getContext()?.requestId;
      });

      assert.equal(req.id, "client_trace-01.abc");
      assert.equal(observedCtxId, "client_trace-01.abc");
      assert.equal(headers["x-request-id"], "client_trace-01.abc");
    });

    it("generates a fresh UUID-backed request ID when X-Request-Id is absent or invalid", () => {
      const invalidCases = [
        undefined,
        null,
        "",
        "   ",
        "bad id with space",
        "bad\r\ninjected",
        "<script>alert(1)</script>",
        "a".repeat(129),
        ["arr-1", "arr-2"],
      ];

      for (const bad of invalidCases) {
        const generated = resolveRequestId(bad);
        assert.notEqual(generated, bad);
        assert.match(generated, REQUEST_ID_REGEX);
        assert.match(generated, /^req_[0-9a-f-]{36}$/i);
      }

      // Middleware rejects invalid x-request-id even if x-correlation-id is also set
      const headers = {};
      const req = {
        method: "GET",
        url: "/v1/media",
        originalUrl: "/v1/media",
        headers: {
          "x-request-id": "bad\nheader",
          "x-correlation-id": "should-not-override-explicit-bad-id",
        },
      };
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        setHeader(k, v) { headers[k.toLowerCase()] = v; },
      });

      requestLogger()(req, res, () => {});
      assert.match(req.id, /^req_[0-9a-f-]{36}$/i);
      assert.equal(headers["x-request-id"], req.id);
    });
  });

  describe("3. V1_ERROR_TYPES & toV1ErrorResponse", () => {
    it("exports all 9 canonical coarse error types", () => {
      assert.deepEqual(Object.values(V1_ERROR_TYPES).sort(), [
        "authentication_error",
        "authorization_error",
        "billing_error",
        "conflict_error",
        "internal_error",
        "not_found_error",
        "rate_limit_error",
        "upstream_error",
        "validation_error",
      ]);
    });

    it("maps every HTTP status code to the exact coarse error type and lowercase snake_case code", () => {
      const cases = [
        { err: new AppError("AUTH_FAILED", "Bad token", { statusCode: 401 }), status: 401, type: "authentication_error", code: "auth_failed" },
        { err: new AppError("INSUFFICIENT_SCOPE", "Forbidden", { statusCode: 403 }), status: 403, type: "authorization_error", code: "insufficient_scope" },
        { err: new AppError("PROJECT_NOT_FOUND", "Project not found", { statusCode: 404 }), status: 404, type: "not_found_error", code: "project_not_found" },
        { err: new ValidationError("INVALID_FIELD", "Missing name"), status: 400, type: "validation_error", code: "invalid_field" },
        { err: new AppError("CONTENT_SAFETY_VIOLATION", "Blocked", { statusCode: 422 }), status: 422, type: "validation_error", code: "content_safety_violation" },
        { err: new InsufficientCreditsError(50, 12), status: 402, type: "billing_error", code: "insufficient_credits" },
        { err: new AppError("DEFAULT_PROJECT_PROTECTED", "Cannot delete default project", { statusCode: 409 }), status: 409, type: "conflict_error", code: "default_project_protected" },
        { err: Object.assign(new Error("Too big"), { statusCode: 413, type: "entity.too.large" }), status: 413, type: "validation_error", code: "payload_too_large" },
        { err: Object.assign(new AppError("RATE_LIMIT_EXCEEDED", "Slow down", { statusCode: 429 }), { retryAfter: 30 }), status: 429, type: "rate_limit_error", code: "rate_limit_exceeded" },
        { err: Object.assign(new Error("Upstream busy"), { statusCode: 503, code: "SERVICE_UNAVAILABLE", retryAfter: 10 }), status: 503, type: "upstream_error", code: "service_unavailable" },
        { err: Object.assign(new Error("Bad gateway leak"), { statusCode: 502 }), status: 502, type: "upstream_error", code: "internal_server_error" },
        { err: new Error("Raw crash"), status: 500, type: "internal_error", code: "internal_server_error" },
      ];

      for (const tc of cases) {
        const res = toV1ErrorResponse(tc.err, { requestId: "req_test_1" });
        assert.equal(res.statusCode, tc.status);
        assert.equal(res.body.error.type, tc.type);
        assert.equal(res.body.error.code, tc.code);
        assert.equal(res.body.error.request_id, "req_test_1");
      }
    });

    it("masks unexpected 5xx messages, sets code internal_server_error, retryable false, and strips details/param", () => {
      const unexpected5xx = [
        Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432 secret=sk-leak"), {
          statusCode: 500,
          code: "DB_CRASH",
          param: "secret_col",
          details: { limit: 10, sql: "SELECT * FROM secret" },
          retryable: true,
        }),
        Object.assign(new Error("wavespeed upstream crash https://secret.internal/x"), {
          statusCode: 502,
          code: "UPSTREAM_BOOM",
          details: { max: 5 },
          retryable: true,
        }),
        Object.assign(new Error("unplanned 503 without retryAfter or SERVICE_UNAVAILABLE"), {
          statusCode: 503,
          code: "INTERNAL_OVERLOAD",
          details: { current: 99 },
          retryable: true,
        }),
      ];

      for (const err of unexpected5xx) {
        const res = toV1ErrorResponse(err, { requestId: "req_mask" });
        assert.equal(res.body.error.message, "Internal server error");
        assert.equal(res.body.error.code, "internal_server_error");
        assert.equal(res.body.error.retryable, false);
        assert.equal("details" in res.body.error, false, "Unexpected 5xx must strip details");
        assert.equal("param" in res.body.error, false, "Unexpected 5xx must strip param");
        assert.deepEqual(res.headers, {});
      }
    });

    it("preserves intentional retryable 503 with Retry-After and retryable: true", () => {
      const err = Object.assign(new Error("Capacity exceeded. Retry shortly."), {
        statusCode: 503,
        code: "SERVICE_UNAVAILABLE",
        retryAfter: 15,
      });
      const res = toV1ErrorResponse(err, { requestId: "req_503" });
      assert.equal(res.statusCode, 503);
      assert.equal(res.headers["Retry-After"], "15");
      assert.equal(res.body.error.type, "upstream_error");
      assert.equal(res.body.error.code, "service_unavailable");
      assert.equal(res.body.error.retryable, true);
      assert.equal(res.body.error.details.retry_after, 15);
    });

    it("scrubs sensitive vendor names, URLs, and SQL fragments from 4xx messages", () => {
      const vendorErr = new ValidationError(
        "INVALID_MEDIA",
        "wavespeed rejected input from https://internal.service.local/bucket"
      );
      const mapped = toV1ErrorResponse(vendorErr, { requestId: "req_scrub" });
      assert.equal(mapped.statusCode, 400);
      assert.ok(!/wavespeed|https:\/\/internal/i.test(mapped.body.error.message));

      const sqlErr = new ValidationError("BAD_QUERY", "SELECT * FROM media WHERE id = 1");
      const mappedSql = toV1ErrorResponse(sqlErr, { requestId: "req_sql" });
      assert.ok(!/SELECT\s+\*/i.test(mappedSql.body.error.message));
    });

    it("populates details ONLY from explicit safe allowlist and never dumps arbitrary err.context", () => {
      const err = new AppError("MEDIA_IN_USE", "Media is still referenced", {
        statusCode: 409,
        context: {
          remaining_links: 3,
          required_scopes: ["media:delete"],
          limit: 100,
          max: 100,
          current: 101,
          currency: "credits",
          // Forbidden arbitrary context keys that MUST be stripped:
          userId: "user-secret-1",
          internalSql: "DELETE FROM media",
          apiKey: "sk_live_secret", // gate:allow-secret
          stackHint: "at foo.js:1",
        },
      });
      const res = toV1ErrorResponse(err, { requestId: "req_allowlist" });
      assert.deepEqual(res.body.error.details, {
        remaining_links: 3,
        required_scopes: ["media:delete"],
        limit: 100,
        max: 100,
        current: 101,
        currency: "credits",
      });

      // InsufficientCreditsError maps required/available into allowlisted credit fields
      const creditRes = toV1ErrorResponse(new InsufficientCreditsError(50, 12), { requestId: "req_cred" });
      assert.deepEqual(creditRes.body.error.details, {
        required_credits: 50,
        available_credits: 12,
        shortfall_credits: 38,
      });

      // Error with only non-allowlisted context omits details completely
      const noisyErr = new ValidationError("BAD_ARG", "Bad argument", {
        context: { secretToken: "abc", internalRowId: 42 },
      });
      const noisyRes = toV1ErrorResponse(noisyErr, { requestId: "req_clean" });
      assert.equal("details" in noisyRes.body.error, false);
    });
  });

  describe("4. encodeCursor, decodeCursor & parsePaginationParams", () => {
    const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000";

    it("round-trips valid timestamp cursors (Z, ms, microseconds, +00:00)", () => {
      for (const ts of [
        "2026-12-01T10:20:30Z",
        "2026-12-01T10:20:30.123Z",
        "2026-12-01T10:20:30.123456+00:00",
      ]) {
        const raw = encodeCursor({ v: 1, t: ts, id: VALID_UUID });
        const decoded = decodeCursor(raw, { mode: "timestamp" });
        assert.deepEqual(decoded, { v: 1, t: ts, id: VALID_UUID });
      }
    });

    it("round-trips valid folder cursors", () => {
      const payload = { v: 1, p: 0, n: "Campaign Shots", id: VALID_UUID };
      const raw = encodeCursor(payload);
      const decoded = decodeCursor(raw, { mode: "folder" });
      assert.deepEqual(decoded, payload);
    });

    it("rejects tampered, malformed, wrong-mode, or invalid-field cursors with 400 invalid_cursor", () => {
      const badTimestampCursors = [
        "",
        null,
        123,
        "not+valid/base64==",
        "!!!invalid!!!",
        Buffer.from("not-json", "utf8").toString("base64url"),
        Buffer.from("[]", "utf8").toString("base64url"),
        encodeCursor({ v: 2, t: "2026-12-01T10:20:30Z", id: VALID_UUID }),
        encodeCursor({ t: "2026-12-01T10:20:30Z", id: VALID_UUID }),
        encodeCursor({ v: 1, t: "2026-02-30T10:20:30Z", id: VALID_UUID }),
        encodeCursor({ v: 1, t: "2026-12-01T10:20:30+02:00", id: VALID_UUID }),
        encodeCursor({ v: 1, t: "2026-12-01", id: VALID_UUID }),
        encodeCursor({ v: 1, t: "2026-12-01T10:20:30Z", id: "not-a-uuid" }),
        encodeCursor({ v: 1, t: "2026-12-01T10:20:30Z", id: VALID_UUID, extra: "tamper" }),
        // Folder cursor decoded in timestamp mode
        encodeCursor({ v: 1, p: 0, n: "Root", id: VALID_UUID }),
      ];

      for (const bad of badTimestampCursors) {
        assert.throws(
          () => decodeCursor(bad, { mode: "timestamp" }),
          (err) =>
            err instanceof ValidationError &&
            err.statusCode === 400 &&
            err.code === "invalid_cursor" &&
            err.param === "cursor"
        );
      }

      const badFolderCursors = [
        encodeCursor({ v: 1, p: -1, n: "Folder", id: VALID_UUID }),
        encodeCursor({ v: 1, p: 1.5, n: "Folder", id: VALID_UUID }),
        encodeCursor({ v: 1, p: "0", n: "Folder", id: VALID_UUID }),
        encodeCursor({ v: 1, p: 0, n: "", id: VALID_UUID }),
        encodeCursor({ v: 1, p: 0, n: "x".repeat(101), id: VALID_UUID }),
        encodeCursor({ v: 1, p: 0, n: "Folder", id: "bad-uuid" }),
        // Timestamp cursor decoded in folder mode
        encodeCursor({ v: 1, t: "2026-12-01T10:20:30Z", id: VALID_UUID }),
      ];

      for (const bad of badFolderCursors) {
        assert.throws(
          () => decodeCursor(bad, { mode: "folder" }),
          (err) =>
            err instanceof ValidationError &&
            err.statusCode === 400 &&
            err.code === "invalid_cursor" &&
            err.param === "cursor"
        );
      }
    });

    it("parsePaginationParams parses defaults, valid limit/cursor, and rejects invalid limits", () => {
      assert.deepEqual(parsePaginationParams({}), { limit: 20, cursor: null, decodedCursor: null });

      const cursor = encodeCursor({ v: 1, t: "2026-12-01T00:00:00.000Z", id: VALID_UUID });
      const parsed = parsePaginationParams({ limit: "50", cursor }, { defaultLimit: 20, maxLimit: 100 });
      assert.equal(parsed.limit, 50);
      assert.equal(parsed.cursor, cursor);
      assert.deepEqual(parsed.decodedCursor, { v: 1, t: "2026-12-01T00:00:00.000Z", id: VALID_UUID });

      for (const badLimit of ["0", "-5", "101", "abc", "12.5"]) {
        assert.throws(
          () => parsePaginationParams({ limit: badLimit }, { defaultLimit: 20, maxLimit: 100 }),
          (err) =>
            err instanceof ValidationError &&
            err.statusCode === 400 &&
            err.code === "invalid_parameter" &&
            err.param === "limit" &&
            err.details?.max === 100
        );
      }
    });
  });

  describe("5. validateSchema (Zod v4)", () => {
    it("returns parsed data for valid payloads and throws structured ValidationError on failure", () => {
      const schema = z.object({
        name: z.string().trim().min(1),
        nested: z.object({
          count: z.number().int().min(1),
        }),
      });

      const ok = validateSchema(schema, { name: "  Hero  ", nested: { count: 3 } });
      assert.deepEqual(ok, { name: "Hero", nested: { count: 3 } });

      let caught = null;
      try {
        validateSchema(schema, { name: "", nested: { count: 0 } }, "body");
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof ValidationError);
      assert.equal(caught.statusCode, 400);
      assert.equal(caught.code, "invalid_parameter");
      assert.equal(caught.param, "name");
      assert.ok(Array.isArray(caught.details?.issues));
      assert.equal(caught.details.issues.length, 2);
      assert.equal(caught.details.issues[0].path, "name");
      assert.equal(caught.details.issues[1].path, "nested.count");

      // Maps cleanly through toV1ErrorResponse
      const mapped = toV1ErrorResponse(caught, { requestId: "req_zod" });
      assert.equal(mapped.statusCode, 400);
      assert.equal(mapped.body.error.type, "validation_error");
      assert.equal(mapped.body.error.code, "invalid_parameter");
      assert.equal(mapped.body.error.param, "name");
      assert.equal(mapped.body.error.details.issues.length, 2);
    });
  });

  describe("6. Edge /v1 Middleware (v1Headers, v1NotFoundHandler, v1ErrorHandler)", () => {
    let server;
    let baseUrl;

    before(async () => {
      const testApp = express();
      testApp.use(requestLogger());
      testApp.use("/v1", v1Headers);
      testApp.use("/v1", express.json({ limit: "256b" }));
      testApp.get("/v1/ok", (req, res) => res.json({ data: { ok: true } }));
      testApp.post("/v1/echo", (req, res) => res.json({ data: req.body }));
      testApp.get("/v1/boom", (req, res, next) => next(new Error("database password=super-secret")));
      testApp.get("/v1/retry", (req, res, next) =>
        next(Object.assign(new Error("Temporarily overloaded"), { statusCode: 503, code: "SERVICE_UNAVAILABLE", retryAfter: 7 }))
      );
      testApp.get("/v1/multer-limit", (req, res, next) =>
        next(Object.assign(new Error("File too large"), { code: "LIMIT_FILE_SIZE" }))
      );
      testApp.use("/v1", v1NotFoundHandler);
      testApp.use("/v1", v1ErrorHandler);

      server = http.createServer(testApp);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
      if (server) await new Promise((resolve) => server.close(resolve));
    });

    it("sets X-API-Version, X-Content-Type-Options, and echoes validated X-Request-Id on 200", async () => {
      const res = await fetch(`${baseUrl}/v1/ok`, {
        headers: { "X-Request-Id": "edge_req-001" },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-api-version"), envConfig.apiVersion);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-request-id"), "edge_req-001");
    });

    it("v1NotFoundHandler returns canonical 404 route_not_found envelope", async () => {
      const res = await fetch(`${baseUrl}/v1/does-not-exist`, {
        headers: { "X-Request-Id": "nf_req-404" },
      });
      assert.equal(res.status, 404);
      assert.equal(res.headers.get("x-api-version"), envConfig.apiVersion);
      const body = await res.json();
      assert.deepEqual(body, {
        error: {
          type: "not_found_error",
          code: "route_not_found",
          message: "Route not found",
          retryable: false,
          request_id: "nf_req-404",
        },
      });
    });

    it("v1ErrorHandler maps malformed JSON (400), oversized payloads (413), LIMIT_FILE_SIZE (413), 503 Retry-After, and masks 500", async () => {
      // 1. Malformed JSON -> 400
      const resBadJson = await fetch(`${baseUrl}/v1/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Request-Id": "bad_json-1" },
        body: "{invalid-json",
      });
      assert.equal(resBadJson.status, 400);
      assert.equal(resBadJson.headers.get("x-api-version"), envConfig.apiVersion);
      const badJsonBody = await resBadJson.json();
      assert.equal(badJsonBody.error.type, "validation_error");
      assert.equal(badJsonBody.error.code, "invalid_json");
      assert.equal(badJsonBody.error.request_id, "bad_json-1");

      // 2. Oversized JSON -> 413 payload_too_large
      const resTooLarge = await fetch(`${baseUrl}/v1/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Request-Id": "big_body-1" },
        body: JSON.stringify({ data: "x".repeat(1024) }),
      });
      assert.equal(resTooLarge.status, 413);
      const tooLargeBody = await resTooLarge.json();
      assert.equal(tooLargeBody.error.type, "validation_error");
      assert.equal(tooLargeBody.error.code, "payload_too_large");

      // 3. Multer LIMIT_FILE_SIZE -> 413 payload_too_large
      const resMulter = await fetch(`${baseUrl}/v1/multer-limit`);
      assert.equal(resMulter.status, 413);
      const multerBody = await resMulter.json();
      assert.equal(multerBody.error.type, "validation_error");
      assert.equal(multerBody.error.code, "payload_too_large");

      // 4. Intentional 503 -> Retry-After + upstream_error
      const res503 = await fetch(`${baseUrl}/v1/retry`, { headers: { "X-Request-Id": "retry-503" } });
      assert.equal(res503.status, 503);
      assert.equal(res503.headers.get("retry-after"), "7");
      const body503 = await res503.json();
      assert.equal(body503.error.type, "upstream_error");
      assert.equal(body503.error.code, "service_unavailable");
      assert.equal(body503.error.retryable, true);

      // 5. Unexpected 500 -> masked internal_server_error
      const res500 = await fetch(`${baseUrl}/v1/boom`, { headers: { "X-Request-Id": "boom-500" } });
      assert.equal(res500.status, 500);
      const body500 = await res500.json();
      assert.deepEqual(body500, {
        error: {
          type: "internal_error",
          code: "internal_server_error",
          message: "Internal server error",
          retryable: false,
          request_id: "boom-500",
        },
      });
    });
  });
});
}

// ─── P2-T2: 24h Stripe-Grade Redis Idempotency Store & /v1 Middleware Tests ───
{
describe("P2-T2 — 24h Redis Idempotency Store (#shared/redis) & /v1 Idempotency Middleware", () => {
  describe("1. Constants, canonicalizeJson, computeRequestFingerprint & buildIdempotencyRedisKey", () => {
    it("exports canonical constants and key format regex", () => {
      assert.equal(IDEMPOTENCY_IN_FLIGHT_TTL_SEC, 60);
      assert.equal(IDEMPOTENCY_COMPLETED_TTL_SEC, 86400);
      assert.match("req_123:abc-XYZ.01", IDEMPOTENCY_KEY_REGEX);
      assert.match("a".repeat(255), IDEMPOTENCY_KEY_REGEX);
      assert.doesNotMatch("", IDEMPOTENCY_KEY_REGEX);
      assert.doesNotMatch("a".repeat(256), IDEMPOTENCY_KEY_REGEX);
      assert.doesNotMatch("bad key with spaces", IDEMPOTENCY_KEY_REGEX);
      assert.doesNotMatch("bad/key", IDEMPOTENCY_KEY_REGEX);
      assert.doesNotMatch("bad@key", IDEMPOTENCY_KEY_REGEX);
      assert.equal(typeof idempotencyStore.acquire, "function");
      assert.equal(typeof idempotencyStore.complete, "function");
      assert.equal(typeof idempotencyStore.release, "function");
      assert.equal(typeof idempotencyStore.resetForTest, "function");
      assert.equal(typeof idempotencyMiddleware, "function");
    });

    it("canonicalizeJson serializes objects deterministically, preserves array order, and ignores undefined object keys", () => {
      assert.equal(canonicalizeJson(null), "null");
      assert.equal(canonicalizeJson(undefined), "null");
      assert.equal(canonicalizeJson(true), "true");
      assert.equal(canonicalizeJson(false), "false");
      assert.equal(canonicalizeJson(42), "42");
      assert.equal(canonicalizeJson(NaN), "null");
      assert.equal(canonicalizeJson(Infinity), "null");
      assert.equal(canonicalizeJson("hello"), '"hello"');

      const a = {
        z: 1,
        a: { d: 4, b: undefined, c: [3, { y: 2, x: 1 }, undefined] },
        ignored: undefined,
      };
      const b = {
        a: { c: [3, { x: 1, y: 2 }, undefined], d: 4 },
        z: 1,
      };
      assert.equal(
        canonicalizeJson(a),
        '{"a":{"c":[3,{"x":1,"y":2},null],"d":4},"z":1}'
      );
      assert.equal(canonicalizeJson(a), canonicalizeJson(b));

      // Array order matters
      assert.notEqual(canonicalizeJson([1, 2]), canonicalizeJson([2, 1]));

      // Date via toJSON
      const dt = new Date("2026-12-01T00:00:00.000Z");
      assert.equal(canonicalizeJson({ created: dt }), '{"created":"2026-12-01T00:00:00.000Z"}');
    });

    it("computeRequestFingerprint produces key-order-independent SHA-256 hex digests", () => {
      const fp1 = computeRequestFingerprint({
        method: "post",
        path: "/v1/generations/",
        body: { prompt: "cat", model: "flux", params: { width: 1024, height: 768, extra: undefined } },
      });
      const fp2 = computeRequestFingerprint({
        method: "POST",
        path: "/v1/generations",
        body: { params: { height: 768, width: 1024 }, model: "flux", prompt: "cat" },
      });
      assert.match(fp1, /^[0-9a-f]{64}$/);
      assert.equal(fp1, fp2);

      // Different payload -> different fingerprint
      const fpDiffBody = computeRequestFingerprint({
        method: "POST",
        path: "/v1/generations",
        body: { model: "flux", prompt: "dog", params: { width: 1024, height: 768 } },
      });
      assert.notEqual(fp1, fpDiffBody);

      // Different method or path -> different fingerprint
      const fpDiffPath = computeRequestFingerprint({
        method: "POST",
        path: "/v1/assets",
        body: { model: "flux", prompt: "cat", params: { width: 1024, height: 768 } },
      });
      assert.notEqual(fp1, fpDiffPath);

      // Missing body normalized to null
      assert.equal(
        computeRequestFingerprint({ method: "POST", path: "/v1/test" }),
        computeRequestFingerprint({ method: "POST", path: "/v1/test", body: null })
      );
    });

    it("buildIdempotencyRedisKey namespaces keys by user, method, normalized path, and key", () => {
      assert.equal(
        buildIdempotencyRedisKey({
          userId: "user-42",
          method: "post",
          path: "/v1/generations/",
          idempotencyKey: "idem_001",
        }),
        "idem:v1:user-42:POST:/v1/generations:idem_001"
      );
      assert.equal(
        buildIdempotencyRedisKey({
          userId: null,
          method: "POST",
          path: "v1//assets/",
          idempotencyKey: "k-2",
        }),
        "idem:v1:anon:POST:/v1/assets:k-2"
      );
    });
  });

  describe("2. createIdempotencyStore (In-Memory Fallback Mode)", () => {
    it("enforces atomic acquire -> in_flight -> complete -> replay, payload_mismatch, release, and TTL expiry", async () => {
      let currentMs = 1_700_000_000_000;
      const store = createIdempotencyStore({
        redis: null,
        useMemoryFallback: true,
        now: () => currentMs,
      });

      const fpA = computeRequestFingerprint({ method: "POST", path: "/v1/generations", body: { prompt: "a" } });
      const fpB = computeRequestFingerprint({ method: "POST", path: "/v1/generations", body: { prompt: "b" } });

      // 1. First acquire -> acquired
      const acq1 = await store.acquire({
        userId: "user-1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "key-1",
        fingerprint: fpA,
        inFlightTtlSec: 60,
      });
      assert.equal(acq1.outcome, "acquired");
      assert.equal(acq1.key, "idem:v1:user-1:POST:/v1/generations:key-1");

      // 2. Concurrent acquire with same fingerprint -> in_flight
      const acqInFlight = await store.acquire({
        userId: "user-1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "key-1",
        fingerprint: fpA,
      });
      assert.equal(acqInFlight.outcome, "in_flight");
      assert.equal(acqInFlight.entry.state, "in_flight");

      // 3. Concurrent acquire with different fingerprint -> payload_mismatch
      const acqMismatchInFlight = await store.acquire({
        userId: "user-1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "key-1",
        fingerprint: fpB,
      });
      assert.equal(acqMismatchInFlight.outcome, "payload_mismatch");

      // 4. Different user with same idempotencyKey -> isolated (acquired)
      const acqOtherUser = await store.acquire({
        userId: "user-2",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "key-1",
        fingerprint: fpB,
      });
      assert.equal(acqOtherUser.outcome, "acquired");

      // 5. Complete -> subsequent acquire replays exact cached response
      await store.complete({
        key: acq1.key,
        fingerprint: fpA,
        statusCode: 201,
        body: { data: { id: "gen_123" } },
        ttlSec: 86400,
      });

      const replay = await store.acquire({
        userId: "user-1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "key-1",
        fingerprint: fpA,
      });
      assert.equal(replay.outcome, "replay");
      assert.equal(replay.entry.status_code, 201);
      assert.deepEqual(replay.entry.body, { data: { id: "gen_123" } });

      // 6. Different fingerprint against completed entry -> payload_mismatch
      const mismatchCompleted = await store.acquire({
        userId: "user-1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "key-1",
        fingerprint: fpB,
      });
      assert.equal(mismatchCompleted.outcome, "payload_mismatch");

      // 7. After 24h TTL expiry -> re-acquired cleanly
      currentMs += 86400 * 1000 + 1;
      const afterExpiry = await store.acquire({
        userId: "user-1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "key-1",
        fingerprint: fpB,
      });
      assert.equal(afterExpiry.outcome, "acquired");

      // 8. Release deletes key immediately and is idempotent on missing key
      await store.release({ key: afterExpiry.key });
      await store.release({ key: "idem:v1:does-not-exist" });
      const afterRelease = await store.acquire({
        userId: "user-1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "key-1",
        fingerprint: fpA,
      });
      assert.equal(afterRelease.outcome, "acquired");

      // 9. resetForTest clears all entries
      store.resetForTest();
      const afterReset = await store.acquire({
        userId: "user-1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "key-1",
        fingerprint: fpB,
      });
      assert.equal(afterReset.outcome, "acquired");
    });
  });

  describe("3. createIdempotencyStore (Mock-Redis set/get/del & Fail-Open Resilience)", () => {
    function createMockRedis() {
      const data = new Map();
      const calls = [];
      return {
        data,
        calls,
        async set(key, value, ...args) {
          calls.push({ op: "set", key, value, args });
          const hasNx = args.includes("NX");
          if (hasNx && data.has(key)) {
            return null;
          }
          data.set(key, value);
          return "OK";
        },
        async get(key) {
          calls.push({ op: "get", key });
          return data.has(key) ? data.get(key) : null;
        },
        async del(key) {
          calls.push({ op: "del", key });
          return data.delete(key) ? 1 : 0;
        },
      };
    }

    it("executes atomic SET EX NX -> GET -> SET EX -> DEL protocol on Redis", async () => {
      const mockRedis = createMockRedis();
      const store = createIdempotencyStore({ redis: mockRedis, useMemoryFallback: false });
      const fp1 = computeRequestFingerprint({ method: "POST", path: "/v1/generations", body: { a: 1 } });
      const fp2 = computeRequestFingerprint({ method: "POST", path: "/v1/generations", body: { a: 2 } });

      // Acquire sets NX with 60s TTL
      const acq = await store.acquire({
        userId: "u1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "k-redis-1",
        fingerprint: fp1,
        inFlightTtlSec: 60,
      });
      assert.equal(acq.outcome, "acquired");
      assert.equal(mockRedis.calls[0].op, "set");
      assert.deepEqual(mockRedis.calls[0].args, ["EX", 60, "NX"]);

      // Concurrent acquire -> SET NX returns null -> GET returns in_flight
      const inflight = await store.acquire({
        userId: "u1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "k-redis-1",
        fingerprint: fp1,
      });
      assert.equal(inflight.outcome, "in_flight");

      // Complete sets 24h TTL without NX
      await store.complete({
        key: acq.key,
        fingerprint: fp1,
        statusCode: 201,
        body: { data: { ok: true } },
        ttlSec: 86400,
      });
      const completeCall = mockRedis.calls.at(-1);
      assert.equal(completeCall.op, "set");
      assert.deepEqual(completeCall.args, ["EX", 86400]);

      // Replay returns cached completed entry
      const replay = await store.acquire({
        userId: "u1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "k-redis-1",
        fingerprint: fp1,
      });
      assert.equal(replay.outcome, "replay");
      assert.equal(replay.entry.status_code, 201);
      assert.deepEqual(replay.entry.body, { data: { ok: true } });

      // Payload mismatch detected
      const mismatch = await store.acquire({
        userId: "u1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "k-redis-1",
        fingerprint: fp2,
      });
      assert.equal(mismatch.outcome, "payload_mismatch");

      // Release calls DEL and never throws when key already gone
      await store.release({ key: acq.key });
      assert.equal(mockRedis.calls.at(-1).op, "del");
      assert.equal(mockRedis.data.has(acq.key), false);
      await store.release({ key: acq.key });
    });

    it("retries SET NX once on raced expiration (SET NX null -> GET null -> retry SET NX)", async () => {
      let setAttempts = 0;
      const raceWinRedis = {
        async set() {
          setAttempts += 1;
          return setAttempts === 2 ? "OK" : null;
        },
        async get() {
          return null;
        },
        async del() {
          return 0;
        },
      };
      const storeWin = createIdempotencyStore({ redis: raceWinRedis, useMemoryFallback: false });
      const resWin = await storeWin.acquire({
        userId: "u1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "k-race-win",
        fingerprint: "fp-race",
      });
      assert.equal(resWin.outcome, "acquired");
      assert.equal(setAttempts, 2);

      // If retry SET NX also returns null and GET is still null -> returns in_flight
      const raceLoseRedis = {
        async set() { return null; },
        async get() { return null; },
        async del() { return 0; },
      };
      const storeLose = createIdempotencyStore({ redis: raceLoseRedis, useMemoryFallback: false });
      const resLose = await storeLose.acquire({
        userId: "u1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "k-race-lose",
        fingerprint: "fp-race",
      });
      assert.equal(resLose.outcome, "in_flight");
    });

    it("fails open cleanly (bypassed: true) on runtime Redis errors or unavailable connection when useMemoryFallback=false", async () => {
      const brokenRedis = {
        async set() { throw new Error("ECONNREFUSED 127.0.0.1:6379"); },
        async get() { throw new Error("ECONNREFUSED 127.0.0.1:6379"); },
        async del() { throw new Error("ECONNREFUSED 127.0.0.1:6379"); },
      };
      const brokenStore = createIdempotencyStore({ redis: brokenRedis, useMemoryFallback: false });
      const acqRes = await brokenStore.acquire({
        userId: "u1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "k-outage",
        fingerprint: "fp-outage",
      });
      assert.equal(acqRes.outcome, "acquired");
      assert.equal(acqRes.bypassed, true);

      const compRes = await brokenStore.complete({
        key: acqRes.key,
        fingerprint: "fp-outage",
        statusCode: 201,
        body: { ok: true },
      });
      assert.equal(compRes.ok, false);
      assert.equal(compRes.bypassed, true);

      const relRes = await brokenStore.release({ key: acqRes.key });
      assert.equal(relRes.ok, false);
      assert.equal(relRes.bypassed, true);

      // Disconnected ioredis client (status === "close") with useMemoryFallback=false
      const disconnectedRedis = {
        status: "close",
        async set() { throw new Error("should not call set when disconnected"); },
        async get() { throw new Error("should not call get when disconnected"); },
        async del() { throw new Error("should not call del when disconnected"); },
      };
      const disconnStore = createIdempotencyStore({ redis: disconnectedRedis, useMemoryFallback: false });
      const disconnAcq = await disconnStore.acquire({
        userId: "u1",
        method: "POST",
        path: "/v1/generations",
        idempotencyKey: "k-disconn",
        fingerprint: "fp-disconn",
      });
      assert.equal(disconnAcq.outcome, "acquired");
      assert.equal(disconnAcq.bypassed, true);
    });
  });

  describe("4. Express HTTP Integration Tests (createIdempotencyMiddleware + v1Headers + v1ErrorHandler)", () => {
    let server;
    let baseUrl;
    let store;
    let handlerCalls;
    let failMode;
    let slowGate;
    let slowStarted;

    before(async () => {
      store = createIdempotencyStore({ redis: null, useMemoryFallback: true });

      const testApp = express();
      testApp.use(requestLogger());
      testApp.use("/v1", v1Headers);
      testApp.use("/v1", express.json());
      // Simulated auth middleware attaching req.user
      testApp.use("/v1", (req, res, next) => {
        req.user = { id: req.get("X-Test-User") || "user-idem-1" };
        next();
      });

      const optionalIdem = createIdempotencyMiddleware({ store, required: false });
      const requiredIdem = createIdempotencyMiddleware({ store, required: true });

      testApp.post("/v1/generations", optionalIdem, async (req, res, next) => {
        handlerCalls += 1;

        if (failMode === "402") {
          return next(new InsufficientCreditsError(50, 10));
        }
        if (failMode === "500") {
          return next(new Error("Simulated DB crash secret=leak"));
        }
        if (failMode === "plain-500") {
          return res.status(500).send("plain failure");
        }
        if (slowGate) {
          if (slowStarted) slowStarted();
          await slowGate;
        }

        return res.status(201).json({
          data: {
            id: `gen_${handlerCalls}`,
            prompt: req.body?.prompt,
            idempotency_key: req.idempotencyKey ?? null,
            fingerprint: req.idempotencyFingerprint ?? null,
          },
        });
      });

      testApp.post("/v1/required-idem", requiredIdem, (req, res) => {
        handlerCalls += 1;
        return res.status(201).json({ data: { call: handlerCalls, key: req.idempotencyKey } });
      });

      testApp.use("/v1", v1NotFoundHandler);
      testApp.use("/v1", v1ErrorHandler);

      server = http.createServer(testApp);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    beforeEach(() => {
      store.resetForTest();
      handlerCalls = 0;
      failMode = null;
      slowGate = null;
      slowStarted = null;
    });

    after(async () => {
      if (server) await new Promise((resolve) => server.close(resolve));
    });

    it("rejects invalid Idempotency-Key with 400 invalid_idempotency_key and missing required key with 400 missing_idempotency_key", async () => {
      // Invalid header characters
      const resBad = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "invalid key with spaces!",
          "X-Request-Id": "idem_bad_1",
        },
        body: JSON.stringify({ prompt: "sunset" }),
      });
      assert.equal(resBad.status, 400);
      assert.equal(resBad.headers.get("x-api-version"), envConfig.apiVersion);
      const badBody = await resBad.json();
      assert.equal(badBody.error.type, "validation_error");
      assert.equal(badBody.error.code, "invalid_idempotency_key");
      assert.equal(badBody.error.param, "Idempotency-Key");
      assert.equal(badBody.error.request_id, "idem_bad_1");
      assert.equal(handlerCalls, 0);

      // Overlong header (> 255 chars)
      const resTooLong = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "k".repeat(256),
        },
        body: JSON.stringify({ prompt: "sunset" }),
      });
      assert.equal(resTooLong.status, 400);
      assert.equal((await resTooLong.json()).error.code, "invalid_idempotency_key");

      // Required mode with absent header -> 400 missing_idempotency_key
      const resMissing = await fetch(`${baseUrl}/v1/required-idem`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "sunset" }),
      });
      assert.equal(resMissing.status, 400);
      const missingBody = await resMissing.json();
      assert.equal(missingBody.error.type, "validation_error");
      assert.equal(missingBody.error.code, "missing_idempotency_key");
      assert.equal(missingBody.error.param, "Idempotency-Key");
      assert.equal(handlerCalls, 0);

      // Optional mode with absent header -> passes through normally
      const resOpt = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "no-key" }),
      });
      assert.equal(resOpt.status, 201);
      assert.equal(resOpt.headers.get("idempotency-key"), null);
      assert.equal(resOpt.headers.get("idempotency-replayed"), null);
      assert.equal(handlerCalls, 1);
    });

    it("executes first POST -> 201 + Idempotency-Key (no Idempotency-Replayed) and replays duplicate POST even with different JSON key order", async () => {
      const firstRes = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "idempotency-key": "  gen-order-test:001  ",
        },
        body: JSON.stringify({
          prompt: "cyberpunk skyline",
          model: "flux-pro",
          options: { steps: 30, cfg: 7.5 },
        }),
      });
      assert.equal(firstRes.status, 201);
      assert.equal(firstRes.headers.get("idempotency-key"), "gen-order-test:001");
      assert.equal(firstRes.headers.get("idempotency-replayed"), null);
      const firstBody = await firstRes.json();
      assert.equal(firstBody.data.id, "gen_1");
      assert.equal(firstBody.data.idempotency_key, "gen-order-test:001");
      assert.match(firstBody.data.fingerprint, /^[0-9a-f]{64}$/);
      assert.equal(handlerCalls, 1);

      // Duplicate POST with identical logical payload serialized in a different key order
      const replayRes = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-order-test:001",
        },
        body: JSON.stringify({
          options: { cfg: 7.5, steps: 30 },
          model: "flux-pro",
          prompt: "cyberpunk skyline",
        }),
      });
      assert.equal(replayRes.status, 201);
      assert.equal(replayRes.headers.get("idempotency-key"), "gen-order-test:001");
      assert.equal(replayRes.headers.get("idempotency-replayed"), "true");
      const replayBody = await replayRes.json();
      assert.deepEqual(replayBody, firstBody);
      assert.equal(handlerCalls, 1, "Handler must be invoked ONCE across original + replayed requests");
    });

    it("rejects duplicate POST with different payload as 422 idempotency_key_reused_with_different_payload", async () => {
      const res1 = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-mismatch-001",
        },
        body: JSON.stringify({ prompt: "mountain lake", aspect_ratio: "16:9" }),
      });
      assert.equal(res1.status, 201);
      assert.equal(handlerCalls, 1);

      const res2 = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-mismatch-001",
        },
        body: JSON.stringify({ prompt: "desert dunes", aspect_ratio: "16:9" }),
      });
      assert.equal(res2.status, 422);
      const body2 = await res2.json();
      assert.equal(body2.error.type, "validation_error");
      assert.equal(body2.error.code, "idempotency_key_reused_with_different_payload");
      assert.equal(body2.error.param, "Idempotency-Key");
      assert.equal(body2.error.retryable, false);
      assert.equal(handlerCalls, 1);
    });

    it("rejects concurrent in-flight POST with 409 idempotency_request_in_progress + Retry-After: 1, then replays after completion", async () => {
      let releaseFirst;
      slowGate = new Promise((resolve) => {
        releaseFirst = resolve;
      });
      const firstEnteredHandler = new Promise((resolve) => {
        slowStarted = resolve;
      });

      const payload = JSON.stringify({ prompt: "slow-render", seed: 42 });
      const firstPromise = fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-inflight-001",
        },
        body: payload,
      });

      // Wait until the first request has acquired the lock and entered the route handler
      await firstEnteredHandler;

      // Second concurrent request arrives while first is still in flight
      const concurrentRes = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-inflight-001",
        },
        body: payload,
      });
      assert.equal(concurrentRes.status, 409);
      assert.equal(concurrentRes.headers.get("retry-after"), "1");
      const concurrentBody = await concurrentRes.json();
      assert.equal(concurrentBody.error.type, "conflict_error");
      assert.equal(concurrentBody.error.code, "idempotency_request_in_progress");
      assert.equal(concurrentBody.error.retryable, true);
      assert.equal(handlerCalls, 1);

      // Allow first request to complete
      releaseFirst();
      const firstRes = await firstPromise;
      assert.equal(firstRes.status, 201);
      assert.equal(firstRes.headers.get("idempotency-key"), "gen-inflight-001");
      assert.equal(firstRes.headers.get("idempotency-replayed"), null);
      const firstBody = await firstRes.json();

      // Subsequent retry now replays cached 201
      const replayRes = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-inflight-001",
        },
        body: payload,
      });
      assert.equal(replayRes.status, 201);
      assert.equal(replayRes.headers.get("idempotency-replayed"), "true");
      assert.deepEqual(await replayRes.json(), firstBody);
      assert.equal(handlerCalls, 1);
    });

    it("releases Idempotency-Key immediately on 402 insufficient_credits and 500 errors so immediate retry succeeds with 201", async () => {
      const payload = JSON.stringify({ prompt: "expensive-video" });

      // 1. 402 InsufficientCreditsError -> releases key before response
      failMode = "402";
      const res402 = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-retry-after-402",
        },
        body: payload,
      });
      assert.equal(res402.status, 402);
      const body402 = await res402.json();
      assert.equal(body402.error.type, "billing_error");
      assert.equal(body402.error.code, "insufficient_credits");
      assert.equal(handlerCalls, 1);

      // Immediate retry after topping up credits -> succeeds fresh with 201
      failMode = null;
      const retry402 = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-retry-after-402",
        },
        body: payload,
      });
      assert.equal(retry402.status, 201);
      assert.equal(retry402.headers.get("idempotency-key"), "gen-retry-after-402");
      assert.equal(retry402.headers.get("idempotency-replayed"), null);
      const retry402Body = await retry402.json();
      assert.equal(retry402Body.data.id, "gen_2");
      assert.equal(handlerCalls, 2);

      // 2. 500 internal error -> releases key before response
      failMode = "500";
      const res500 = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-retry-after-500",
        },
        body: payload,
      });
      assert.equal(res500.status, 500);
      const body500 = await res500.json();
      assert.equal(body500.error.code, "internal_server_error");
      assert.equal(handlerCalls, 3);

      // Immediate retry -> succeeds fresh with 201
      failMode = null;
      const retry500 = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-retry-after-500",
        },
        body: payload,
      });
      assert.equal(retry500.status, 201);
      assert.equal(retry500.headers.get("idempotency-key"), "gen-retry-after-500");
      assert.equal(retry500.headers.get("idempotency-replayed"), null);
      assert.equal(handlerCalls, 4);

      // 3. Non-JSON 500 response -> releases key via close/finish cleanup
      failMode = "plain-500";
      const resPlain = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-retry-after-plain",
        },
        body: payload,
      });
      assert.equal(resPlain.status, 500);
      await resPlain.text();

      failMode = null;
      const retryPlain = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "gen-retry-after-plain",
        },
        body: payload,
      });
      assert.equal(retryPlain.status, 201);
      assert.equal(retryPlain.headers.get("idempotency-key"), "gen-retry-after-plain");
      assert.equal(handlerCalls, 6);
    });
  });
});
}
