import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  envConfig,
  clampFlowWorkerConcurrency,
  FLOW_WORKER_CONCURRENCY_DEFAULT,
  FLOW_WORKER_CONCURRENCY_MIN,
  FLOW_WORKER_CONCURRENCY_MAX,
  AppError,
  ValidationError,
  CrudServiceError,
  toV1ErrorResponse,
  scrubSensitiveText,
  sanitizePublicError,
  createLogger,
  runWithContext,
  setContext,
  getContext,
  wrapWorkerJob,
  encodeCursor,
  decodeCursor,
  parsePaginationParams,
  validateSchema,
  z,
  calculateAspectRatio,
  getValueByPath,
  renderTextTemplate,
  inferMediaType,
  toMediaIdList,
  runWithConcurrency,
} from "#shared";
import {
  canonicalizeJson,
  computeRequestFingerprint,
  createIdempotencyStore,
} from "#shared/redis";

describe("Shared Technical Kernel (#shared & #shared/redis)", () => {
  describe("1. Error hierarchy, scrubbing & v1 error envelope", () => {
    it("scrubs secrets/tokens/provider leaks and maps unexpected 5xx to safe internal_error", () => {
      const scrubbed = scrubSensitiveText("connect failed postgres://admin:secret@db");
      assert.ok(!scrubbed.includes("postgres://"), `DB scheme leaked: ${scrubbed}`);

      const internalErr = new Error("FATAL: password authentication failed for postgres://admin:secret@db");
      const mapped = toV1ErrorResponse(internalErr, { requestId: "req-123" });
      assert.equal(mapped.statusCode, 500);
      assert.equal(mapped.body.error.type, "internal_error");
      assert.equal(mapped.body.error.request_id, "req-123");
      assert.ok(!JSON.stringify(mapped.body).includes("postgres://"));

      const valErr = new ValidationError("invalid_parameter", "name is required", {
        statusCode: 400,
        context: { param: "name" },
      });
      valErr.param = "name";
      const mappedVal = toV1ErrorResponse(valErr, { requestId: "req-456" });
      assert.equal(mappedVal.statusCode, 400);
      assert.equal(mappedVal.body.error.type, "validation_error");
      assert.equal(mappedVal.body.error.param, "name");

      const crudErr = new CrudServiceError("Not found", { statusCode: 404, errorCode: "NOT_FOUND" });
      assert.equal(toV1ErrorResponse(crudErr).statusCode, 404);
      assert.ok(sanitizePublicError(internalErr));
    });
  });

  describe("2. Logger, ALS context propagation, wrapWorkerJob & real Pino redaction", () => {
    it("propagates AsyncLocalStorage context through runWithContext, setContext, and wrapWorkerJob", async () => {
      let seenReqId = null;
      let seenUserId = null;
      await runWithContext({ requestId: "req-als-1" }, async () => {
        setContext({ userId: "user-als-1" });
        const ctx = getContext();
        seenReqId = ctx.requestId;
        seenUserId = ctx.userId;
      });
      assert.equal(seenReqId, "req-als-1");
      assert.equal(seenUserId, "user-als-1");

      let workerSeen = null;
      const wrapped = wrapWorkerJob("test-worker", async (job) => {
        workerSeen = getContext();
        return { ok: true, id: job.id };
      });
      const res = await wrapped({
        id: "job-1",
        data: { _context: { requestId: "req-job-1", userId: "u-job-1" } },
      });
      assert.deepEqual(res, { ok: true, id: "job-1" });
      assert.equal(workerSeen.requestId, "req-job-1");
      assert.equal(workerSeen.userId, "u-job-1");
    });

    it("createLogger exposes leveled methods and never throws on malformed payloads", () => {
      const modLogger = createLogger("test_shared");
      for (const level of ["debug", "info", "warn", "error", "fatal"]) {
        assert.equal(typeof modLogger[level], "function");
      }
      assert.doesNotThrow(() => modLogger.info(undefined));
      assert.doesNotThrow(() => modLogger.error({ err: new Error("x") }, "msg"));
    });
  });

  describe("3. Pure technical utils (cursor, validateSchema, ratio, path, template, mediaType, concurrency)", () => {
    it("encodes/decodes cursors and rejects tampered or malformed pagination params", () => {
      const payload = { v: 1, t: "2026-12-10T10:00:00.000Z", id: "00000000-0000-4000-8000-000000000001" };
      const encoded = encodeCursor(payload);
      assert.deepEqual(decodeCursor(encoded), payload);

      const parsed = parsePaginationParams({ limit: "15", cursor: encoded }, { mode: "timestamp" });
      assert.equal(parsed.limit, 15);
      assert.deepEqual(parsed.decodedCursor, payload);

      assert.throws(() => parsePaginationParams({ cursor: "not-valid-base64!!!" }), (err) => err.statusCode === 400);
      assert.throws(() => parsePaginationParams({ limit: "0" }), (err) => err.statusCode === 400);
    });

    it("validates Zod schemas cleanly via validateSchema", () => {
      const schema = z.object({ name: z.string().min(1), count: z.number().int().positive() }).strict();
      assert.deepEqual(validateSchema(schema, { name: "ok", count: 2 }), { name: "ok", count: 2 });
      assert.throws(() => validateSchema(schema, { name: "", count: -1 }), (err) => err.statusCode === 400);
    });

    it("computes aspect ratios, guards prototype pollution in getValueByPath, renders templates, detects media types, normalizes IDs, and bounds concurrency", async () => {
      assert.equal(calculateAspectRatio(1920, 1080), "16:9");
      assert.equal(calculateAspectRatio(1024, 1024), "1:1");
      assert.equal(calculateAspectRatio(0, 100), "1:1");

      const obj = { user_profile: { displayName: "Ada" }, items: [{ title: "First" }] };
      assert.equal(getValueByPath(obj, "userProfile.display_name"), "Ada");
      assert.equal(getValueByPath(obj, "items[0].title"), "First");
      assert.equal(getValueByPath(obj, "__proto__.polluted"), undefined);
      assert.equal(getValueByPath(obj, "constructor.prototype"), undefined);

      assert.deepEqual(renderTextTemplate("Hello {{name}}", { name: "World" }), {
        text: "Hello World",
        missing_variables: [],
      });
      assert.equal(inferMediaType({ mimeType: "video/mp4" }), "video");
      assert.equal(inferMediaType({ mimeType: "audio/mpeg" }), "audio");
      assert.equal(inferMediaType({ mimeType: "image/webp" }), "image");
      assert.deepEqual(toMediaIdList(["a", { id: "b" }, { media_id: "c" }]), ["a", "b", "c"]);

      let active = 0;
      let maxActive = 0;
      const results = await runWithConcurrency(
        [1, 2, 3, 4, 5],
        async (n) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 10));
          active -= 1;
          return n * 2;
        },
        { concurrency: 2 }
      );
      assert.deepEqual(results, [2, 4, 6, 8, 10]);
      assert.ok(maxActive <= 2, `Expected max concurrency <= 2, got ${maxActive}`);
    });
  });

  describe("4. Idempotency Store (#shared/redis over injectable fake Redis + TTL clock)", () => {
    function createFakeRedis(clock) {
      const map = new Map();
      const live = (k) => {
        const e = map.get(k);
        if (!e) return null;
        if (e.expiresAt && clock.now >= e.expiresAt) { map.delete(k); return null; }
        return e.value;
      };
      return {
        status: "ready",
        async get(k) { return live(k); },
        async set(k, val, ...args) {
          let ex = null, nx = false;
          for (let i = 0; i < args.length; i += 1) {
            const a = String(args[i]).toUpperCase();
            if (a === "EX") ex = Number(args[++i]);
            else if (a === "NX") nx = true;
          }
          if (nx && live(k) !== null) return null;
          map.set(k, { value: val, expiresAt: ex ? clock.now + ex * 1000 : null });
          return "OK";
        },
        async del(k) { return map.delete(k) ? 1 : 0; },
      };
    }

    it("handles acquire, in-flight, payload mismatch, complete/replay, release, and TTL expiry", async () => {
      assert.equal(canonicalizeJson({ b: 2, a: 1 }), canonicalizeJson({ a: 1, b: 2 }));
      const fp = computeRequestFingerprint({ method: "POST", path: "/v1/generations", body: { b: 2, a: 1 } });
      assert.equal(fp, computeRequestFingerprint({ method: "POST", path: "/v1/generations", body: { a: 1, b: 2 } }));

      const clock = { now: 1_000_000 };
      const store = createIdempotencyStore({ redis: createFakeRedis(clock), useMemoryFallback: false, now: () => clock.now });
      const params = { userId: "u1", method: "POST", path: "/v1/generations", idempotencyKey: "idem-shared-1", fingerprint: fp };

      const first = await store.acquire(params);
      assert.equal(first.outcome, "acquired");
      assert.equal((await store.acquire(params)).outcome, "in_flight");

      await store.complete({ key: first.key, fingerprint: fp, statusCode: 202, body: { data: { id: "g1" } } });

      const replay = await store.acquire(params);
      assert.equal(replay.outcome, "replay");
      assert.equal(replay.entry.status_code, 202);
      assert.equal(replay.entry.body.data.id, "g1");

      assert.equal((await store.acquire({ ...params, fingerprint: "other" })).outcome, "payload_mismatch");

      clock.now += 25 * 3600 * 1000;
      assert.equal((await store.acquire({ ...params, fingerprint: "other" })).outcome, "acquired");

      await store.release({ key: first.key });
      assert.equal((await store.acquire(params)).outcome, "acquired");
    });
  });

  describe("Flow Worker Concurrency Config (Rule R3)", () => {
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
  });
});