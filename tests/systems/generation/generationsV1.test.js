import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import { randomUUID } from "node:crypto";

import * as generationApiNamespace from "#generation/api";
import { generationsRouter } from "#generation/api";
import * as generationToolsNamespace from "#generation/tools";
import {
  GenerationRepository,
  GenerationV1Service,
  WorkflowDispatchService,
  configureGeneration,
} from "#generation/tools";
import { BillingInsufficientFundsError } from "#billing/tools";
import { configureMedia, getMediaRepository } from "#media/tools";
import { AppError, encodeCursor } from "#shared";
import { supabase } from "#shared/db/supabase.js";
import { redisConnection, workerRedisConnection, rateLimitRedisConnection } from "#shared/redis";
import { v1ErrorHandler, v1NotFoundHandler } from "../../../src/api/v1/middleware/v1ErrorHandler.js";
import { getGenerationServices } from "../../../src/systems/generation/internal/services/serviceAccessor.js";
import {
  processUseCaseJob,
  handleUseCaseWorkerFailure,
} from "../../../src/systems/generation/internal/workers/useCaseWorker.js";
import { resetLimitersForTest } from "../../../src/systems/identity/internal/middleware/rateLimit.js";
import "../../../src/container.js";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const PROJ_DEFAULT = "33333333-3333-4333-8333-333333333333";
const PROJ_CUSTOM = "44444444-4444-4444-8444-444444444444";
const PROJ_FOREIGN = "55555555-5555-4555-8555-555555555555";
const ASSET_OWNED = "66666666-6666-4666-8666-666666666666";
const ASSET_VIDEO = "77777777-7777-4777-8777-777777777777";
const ASSET_FOREIGN = "88888888-8888-4888-8888-888888888888";
const CHAR_OWNED = "99999999-9999-4999-8999-999999999999";
const MEDIA_IMG_SRC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEDIA_VID_SRC = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

after(async () => {
  await Promise.allSettled([
    rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect()),
    redisConnection?.quit().catch(() => redisConnection?.disconnect()),
    workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect()),
  ]);
});

// ── 1. Gateway Sealing Contract ──────────────────────────────────────────────

describe("P2-T5 — Sealed #generation/api & #generation/tools Gateways", () => {
  it("seals #generation/api to ONLY generationsRouter (retires imagesRouter & videoRouter)", () => {
    assert.deepEqual(Object.keys(generationApiNamespace), ["generationsRouter"]);
    assert.equal(typeof generationsRouter, "function");
    assert.equal(generationApiNamespace.imagesRouter, undefined);
    assert.equal(generationApiNamespace.videoRouter, undefined);
  });

  it("exports GenerationRepository and GenerationV1Service from #generation/tools", () => {
    assert.equal(typeof generationToolsNamespace.GenerationRepository, "function");
    assert.equal(typeof generationToolsNamespace.GenerationV1Service, "function");
    assert.deepEqual(
      Object.keys(generationToolsNamespace).sort(),
      [
        "GenerationRepository",
        "GenerationRequestService",
        "GenerationService",
        "GenerationV1Service",
        "WorkflowDispatchService",
        "configureGeneration",
        "startGenerationWorker",
      ]
    );
  });
});

// ── 2. GenerationRepository Unit Tests ───────────────────────────────────────

describe("P2-T5 — GenerationRepository (public.generations)", () => {
  function createMockSupabaseForGenerations({ rows = [], createError = null } = {}) {
    const calls = { from: [], eq: [], in: [], or: [], order: [], limit: [], insert: [], update: [] };
    let currentRows = [...rows];

    const buildQuery = () => {
      const filters = [];
      let updatePayload = null;
      let insertPayload = null;
      let limitVal = null;

      const builder = {
        select() {
          return builder;
        },
        insert(payload) {
          insertPayload = payload;
          calls.insert.push(payload);
          return builder;
        },
        update(payload) {
          updatePayload = payload;
          calls.update.push(payload);
          return builder;
        },
        eq(col, val) {
          filters.push({ op: "eq", col, val });
          calls.eq.push([col, val]);
          return builder;
        },
        in(col, vals) {
          filters.push({ op: "in", col, vals });
          calls.in.push([col, vals]);
          return builder;
        },
        or(expr) {
          calls.or.push(expr);
          return builder;
        },
        order(col, opts) {
          calls.order.push([col, opts]);
          return builder;
        },
        limit(n) {
          limitVal = n;
          calls.limit.push(n);
          return builder;
        },
        async single() {
          if (insertPayload) {
            if (createError) return { data: null, error: createError };
            const row = {
              created_at: "2026-12-18T10:00:00.000Z",
              ...insertPayload,
            };
            currentRows.push(row);
            return { data: row, error: null };
          }
          return { data: null, error: null };
        },
        async maybeSingle() {
          const matched = currentRows.filter((row) =>
            filters.every((f) =>
              f.op === "eq" ? row[f.col] === f.val : f.vals.includes(row[f.col])
            )
          );
          if (updatePayload) {
            if (matched.length === 0) return { data: null, error: null };
            const updated = Object.assign(matched[0], updatePayload);
            return { data: { ...updated }, error: null };
          }
          return { data: matched[0] ? { ...matched[0] } : null, error: null };
        },
        then(resolve) {
          let matched = currentRows.filter((row) =>
            filters.every((f) =>
              f.op === "eq" ? row[f.col] === f.val : f.vals.includes(row[f.col])
            )
          );
          if (limitVal !== null) {
            matched = matched.slice(0, limitVal);
          }
          return resolve({ data: matched, error: null });
        },
      };
      return builder;
    };

    const client = {
      from(table) {
        calls.from.push(table);
        return buildQuery();
      },
    };
    return { client, calls, rows: currentRows };
  }

  it("create normalizes numeric credits and translates Postgres 23505 with constraint name", async () => {
    const { client, calls } = createMockSupabaseForGenerations();
    const repo = new GenerationRepository(client);
    const created = await repo.create({
      id: randomUUID(),
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      model: "nano_banana_2_1",
      modality: "image",
      operation: "generate",
      workflow_id: "image-generation-v3",
      status: "queued",
      credits_held: "11.00",
      credits_charged: "0.00",
    });

    assert.equal(calls.from[0], "generations");
    assert.equal(created.credits_held, 11);
    assert.equal(created.credits_charged, 0);
    assert.deepEqual(created.media_ids, []);

    const dupMock = createMockSupabaseForGenerations({
      createError: {
        code: "23505",
        message: 'duplicate key value violates unique constraint "idx_generations_user_idem"',
        details: "Key (user_id, idempotency_key)=(u1, k1) already exists.",
      },
    });
    const dupRepo = new GenerationRepository(dupMock.client);
    await assert.rejects(
      () => dupRepo.create({ id: randomUUID(), user_id: USER_A, idempotency_key: "k1" }),
      (err) => {
        assert.equal(err.code, "23505");
        assert.equal(err.constraint, "idx_generations_user_idem");
        return true;
      }
    );
  });

  it("listPaginated applies ORDER BY created_at DESC, id DESC LIMIT limit + 1, filters, and rejects cursor injection", async () => {
    const g1 = {
      id: "10000000-0000-4000-8000-000000000001",
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      asset_id: ASSET_OWNED,
      status: "succeeded",
      modality: "image",
      model: "nano_banana_2_1",
      created_at: "2026-12-18T12:00:00.000Z",
    };
    const g2 = {
      id: "10000000-0000-4000-8000-000000000002",
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      asset_id: ASSET_OWNED,
      status: "succeeded",
      modality: "image",
      model: "nano_banana_2_1",
      created_at: "2026-12-18T11:00:00.000Z",
    };
    const g3 = {
      id: "10000000-0000-4000-8000-000000000003",
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      asset_id: ASSET_OWNED,
      status: "succeeded",
      modality: "image",
      model: "nano_banana_2_1",
      created_at: "2026-12-18T10:00:00.000Z",
    };

    const { client, calls } = createMockSupabaseForGenerations({ rows: [g1, g2, g3] });
    const repo = new GenerationRepository(client);
    const page = await repo.listPaginated({
      userId: USER_A,
      projectId: PROJ_DEFAULT,
      assetId: ASSET_OWNED,
      status: "succeeded",
      modality: "image",
      model: "nano_banana_2_1",
      limit: 2,
      decodedCursor: { v: 1, t: "2026-12-18T13:00:00.000Z", id: "10000000-0000-4000-8000-000000000099" },
    });

    assert.equal(page.items.length, 2);
    assert.equal(page.hasMore, true);
    assert.ok(page.nextCursor);
    assert.deepEqual(calls.limit, [3]);
    assert.deepEqual(calls.order, [
      ["created_at", { ascending: false }],
      ["id", { ascending: false }],
    ]);
    assert.equal(
      calls.or[0],
      "created_at.lt.2026-12-18T13:00:00.000Z,and(created_at.eq.2026-12-18T13:00:00.000Z,id.lt.10000000-0000-4000-8000-000000000099)"
    );

    await assert.rejects(
      () =>
        repo.listPaginated({
          userId: USER_A,
          decodedCursor: { v: 1, t: "2026-12-18T13:00:00Z,id.gt.0", id: g1.id },
        }),
      (err) => err.statusCode === 400 && err.code === "invalid_cursor"
    );
  });

  it("markCanceled is conditional on status = 'queued' and returns null when worker already started processing", async () => {
    const queuedId = randomUUID();
    const processingId = randomUUID();
    const { client } = createMockSupabaseForGenerations({
      rows: [
        { id: queuedId, user_id: USER_A, status: "queued", credits_held: 11, credits_charged: 0 },
        { id: processingId, user_id: USER_A, status: "processing", credits_held: 11, credits_charged: 0 },
      ],
    });
    const repo = new GenerationRepository(client);

    const canceled = await repo.markCanceled(queuedId);
    assert.equal(canceled?.status, "canceled");
    assert.equal(canceled?.credits_charged, 0);

    // Second cancel or canceling a processing generation returns null
    assert.equal(await repo.markCanceled(queuedId), null);
    assert.equal(await repo.markCanceled(processingId), null);
  });
});

// ── 3. Full HTTP + Service Integration Tests for /v1/generations ─────────────

describe("P2-T5 — Unified /v1/generations HTTP & Domain Lifecycle", () => {
  let server;
  let baseUrl;
  let origGetUser;
  let origGenerationV1Service;

  let generationsStore;
  let assetsStore;
  let mediaStore;
  let assetMediaStore;
  let characterMediaStore;
  let reserveCalls;
  let rollbackCalls;
  let dispatchCalls;
  let removedJobIds;
  let failedOpsCalls;
  let resolveProjectCalls;
  let mockRedisLock;
  let nextReserveError;
  let nextDispatchError;
  let nextRollbackError;
  let nextCreateDuplicateKey;

  function createHarnessService(overrides = {}) {
    const generationRepo = {
      async create(row) {
        if (nextCreateDuplicateKey && row.idempotency_key === nextCreateDuplicateKey) {
          const err = new Error('duplicate key value violates unique constraint "idx_generations_user_idem"');
          err.code = "23505";
          err.constraint = "idx_generations_user_idem";
          throw err;
        }
        const saved = {
          created_at: new Date().toISOString(),
          started_at: null,
          completed_at: null,
          error_code: null,
          error_message: null,
          ...row,
        };
        generationsStore.set(saved.id, saved);
        return { ...saved };
      },
      async findById(id) {
        const row = generationsStore.get(id);
        return row ? { ...row } : null;
      },
      async findOwnedById(id, userId) {
        const row = generationsStore.get(id);
        if (!row || row.user_id !== userId) return null;
        return { ...row };
      },
      async findByIdempotencyKey(userId, key) {
        for (const row of generationsStore.values()) {
          if (row.user_id === userId && row.idempotency_key === key) {
            return { ...row };
          }
        }
        return null;
      },
      async listPaginated({ userId, projectId, assetId, status, modality, model, limit = 20, decodedCursor = null }) {
        let items = [...generationsStore.values()].filter((r) => r.user_id === userId);
        if (projectId) items = items.filter((r) => r.project_id === projectId);
        if (assetId) items = items.filter((r) => r.asset_id === assetId);
        if (status) items = items.filter((r) => r.status === status);
        if (modality) items = items.filter((r) => r.modality === modality);
        if (model) items = items.filter((r) => r.model === model);

        items.sort((a, b) => {
          if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
          return a.id < b.id ? 1 : -1;
        });

        if (decodedCursor) {
          items = items.filter(
            (r) =>
              r.created_at < decodedCursor.t ||
              (r.created_at === decodedCursor.t && r.id < decodedCursor.id)
          );
        }

        const hasMore = items.length > limit;
        const page = hasMore ? items.slice(0, limit) : items;
        const last = hasMore ? page[page.length - 1] : null;
        const nextCursor = last ? encodeCursor({ v: 1, t: last.created_at, id: last.id }) : null;
        return { items: page.map((r) => ({ ...r })), hasMore, nextCursor };
      },
      async markProcessing(id, { startedAt = new Date().toISOString() } = {}) {
        const row = generationsStore.get(id);
        if (!row || row.status !== "queued") return null;
        row.status = "processing";
        row.started_at = startedAt;
        return { ...row };
      },
      async markSucceeded(id, { creditsCharged = 0, completedAt = new Date().toISOString() } = {}) {
        const row = generationsStore.get(id);
        if (!row || !["queued", "processing"].includes(row.status)) return null;
        row.status = "succeeded";
        row.credits_charged = creditsCharged;
        row.completed_at = completedAt;
        return { ...row };
      },
      async markFailed(id, { errorCode, errorMessage, completedAt = new Date().toISOString() } = {}) {
        const row = generationsStore.get(id);
        if (!row || !["queued", "processing"].includes(row.status)) return null;
        row.status = "failed";
        row.error_code = errorCode;
        row.error_message = errorMessage;
        row.credits_charged = 0;
        row.completed_at = completedAt;
        return { ...row };
      },
      async markCanceled(id, { completedAt = new Date().toISOString() } = {}) {
        const row = generationsStore.get(id);
        if (!row || row.status !== "queued") return null;
        row.status = "canceled";
        row.credits_charged = 0;
        row.completed_at = completedAt;
        return { ...row };
      },
    };

    const db = {
      assets: {
        async findById(id) {
          return assetsStore.get(id) || null;
        },
        async createAsset(row) {
          assetsStore.set(row.id, { ...row });
          return { ...row };
        },
      },
      assetMedia: {
        async getPrimaryMedia(assetId) {
          const links = assetMediaStore.filter((l) => l.asset_id === assetId && l.is_primary);
          const primaryLink = links[links.length - 1];
          if (!primaryLink) return null;
          const m = mediaStore.get(primaryLink.media_id);
          return m ? { ...m, ...primaryLink, id: m.id } : null;
        },
        async findByAsset(assetId) {
          return assetMediaStore
            .filter((l) => l.asset_id === assetId)
            .map((l) => ({ ...(mediaStore.get(l.media_id) || {}), ...l, id: l.media_id }));
        },
        async findByMedia(mediaId) {
          return assetMediaStore.filter((l) => l.media_id === mediaId);
        },
        async linkMedia({ assetId, mediaId, role, isPrimary = true, is_primary = isPrimary }) {
          const row = {
            asset_id: assetId,
            media_id: mediaId,
            role: role || "output",
            version_number: 1,
            is_primary,
          };
          assetMediaStore.push(row);
          return row;
        },
        async attachVersion({ assetId, mediaId, role, parentMediaId, setPrimary = true }) {
          if (setPrimary) {
            for (const l of assetMediaStore) {
              if (l.asset_id === assetId) l.is_primary = false;
            }
          }
          const existingVersions = assetMediaStore.filter((l) => l.asset_id === assetId);
          const nextVer = existingVersions.length + 1;
          const row = {
            asset_id: assetId,
            media_id: mediaId,
            role: role || "edit",
            parent_media_id: parentMediaId || null,
            version_number: nextVer,
            is_primary: setPrimary,
          };
          assetMediaStore.push(row);
          return row;
        },
      },
      media: {
        async createMedia(m) {
          const row = { status: "processing", ...m, id: m.id || randomUUID() };
          mediaStore.set(row.id, row);
          return { ...row };
        },
        async findById(id) {
          return mediaStore.get(id) ? { ...mediaStore.get(id) } : null;
        },
        async findByIds(ids) {
          return ids.map((id) => mediaStore.get(id)).filter(Boolean).map((r) => ({ ...r }));
        },
        async failMediaIfNotSuccess(id, errorMessage) {
          const m = mediaStore.get(id);
          if (!m || m.status === "success") return null;
          m.status = "failed";
          m.error_message = errorMessage;
          return { ...m };
        },
        async updateMedia(id, patch) {
          const m = mediaStore.get(id) || { id };
          Object.assign(m, patch);
          mediaStore.set(id, m);
          return { ...m };
        },
      },
      characters: {
        async findByCharacterId(id) {
          if (id === CHAR_OWNED) {
            return {
              id: CHAR_OWNED,
              user_id: USER_A,
              project_id: PROJ_DEFAULT,
              name: "Aria",
              description: "Cyberpunk scout",
            };
          }
          return null;
        },
      },
      characterMedia: {
        async attachMedia(row) {
          characterMediaStore.push(row);
          return row;
        },
      },
    };

    const workflowDispatcher = {
      async dispatch(payload) {
        dispatchCalls.push(payload);
        if (nextDispatchError) {
          throw nextDispatchError;
        }
        return {
          status: "queued",
          workflowId: payload.useCaseId || payload.workflow?.id,
          executionId: payload.executionId,
          runId: payload.executionId,
          jobId: payload.jobId,
        };
      },
      async removeJob(jobId) {
        removedJobIds.push(jobId);
        return { removed: true, jobId };
      },
    };

    const assertOwns = async (resourceType, id, userId) => {
      if (resourceType === "project") {
        if (userId === USER_A && (id === PROJ_DEFAULT || id === PROJ_CUSTOM)) {
          return { id, user_id: USER_A };
        }
        throw new AppError("not_found", "Project not found", { statusCode: 404 });
      }
      if (resourceType === "asset") {
        const asset = assetsStore.get(id);
        if (asset && asset.user_id === userId) return asset;
        throw new AppError("not_found", "Asset not found", { statusCode: 404 });
      }
      if (resourceType === "character") {
        if (userId === USER_A && id === CHAR_OWNED) {
          return { id: CHAR_OWNED, user_id: USER_A, project_id: PROJ_DEFAULT, name: "Aria", description: "Cyberpunk scout" };
        }
        throw new AppError("not_found", "Character not found", { statusCode: 404 });
      }
      throw new AppError("not_found", `${resourceType} not found`, { statusCode: 404 });
    };

    const assertOwnsAny = async (_types, id, userId) => {
      if (
        userId === USER_A &&
        [ASSET_OWNED, ASSET_VIDEO, CHAR_OWNED, MEDIA_IMG_SRC, MEDIA_VID_SRC].includes(id)
      ) {
        return { id, user_id: USER_A };
      }
      throw new AppError("not_found", "Resource not found", { statusCode: 404 });
    };

    const resolveProjectId = async ({ userId, projectId, folderId }) => {
      resolveProjectCalls.push({ userId, projectId, folderId });
      if (!projectId || projectId === "default") {
        return PROJ_DEFAULT;
      }
      if (userId === USER_A && (projectId === PROJ_DEFAULT || projectId === PROJ_CUSTOM)) {
        return projectId;
      }
      throw new AppError("not_found", "Project not found", { statusCode: 404 });
    };

    const reserveCredits = async (args) => {
      reserveCalls.push(args);
      if (nextReserveError) {
        throw nextReserveError;
      }
      return { reserved: true, referenceId: args.referenceId, amount: args.amount };
    };

    const rollbackCredits = async (refId) => {
      rollbackCalls.push(refId);
      if (nextRollbackError) {
        throw nextRollbackError;
      }
      return { rolledBack: true, referenceId: refId };
    };

    const failedOpsService = {
      async record(op) {
        failedOpsCalls.push(op);
      },
    };

    return {
      generationRepo,
      service: new GenerationV1Service({
        db,
        generationRepo,
        workflowDispatcher,
        resolveProjectId,
        reserveCredits,
        rollbackCredits,
        failedOpsService,
        assertOwns,
        assertOwnsAny,
        redis: mockRedisLock,
        ...overrides,
      }),
    };
  }

  before(async () => {
    origGetUser = supabase.auth.getUser;
    origGenerationV1Service = getGenerationServices().generationV1Service;

    supabase.auth.getUser = async (token) => {
      if (token === "token-user-a") return { data: { user: { id: USER_A } }, error: null };
      if (token === "token-user-b") return { data: { user: { id: USER_B } }, error: null };
      return { data: { user: null }, error: new Error("Invalid token") };
    };

    const app = express();
    app.use(express.json());
    app.use("/v1/generations", generationsRouter);
    app.use(v1NotFoundHandler);
    app.use(v1ErrorHandler);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    supabase.auth.getUser = origGetUser;
    configureGeneration({ generationV1Service: origGenerationV1Service });
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    resetLimitersForTest();
    generationsStore = new Map();
    assetsStore = new Map([
      [
        ASSET_OWNED,
        { id: ASSET_OWNED, user_id: USER_A, project_id: PROJ_DEFAULT, source_type: "generation" },
      ],
      [
        ASSET_VIDEO,
        { id: ASSET_VIDEO, user_id: USER_A, project_id: PROJ_DEFAULT, source_type: "generation" },
      ],
      [
        ASSET_FOREIGN,
        { id: ASSET_FOREIGN, user_id: USER_B, project_id: PROJ_FOREIGN, source_type: "generation" },
      ],
    ]);
    mediaStore = new Map([
      [
        MEDIA_IMG_SRC,
        {
          id: MEDIA_IMG_SRC,
          project_id: PROJ_DEFAULT,
          user_id: USER_A,
          status: "success",
          url: "https://cdn.example.com/source-v1.png",
          media_type: "image",
          mime_type: "image/png",
          width: 1024,
          height: 1024,
          file_size: 204800,
        },
      ],
      [
        MEDIA_VID_SRC,
        {
          id: MEDIA_VID_SRC,
          project_id: PROJ_DEFAULT,
          user_id: USER_A,
          status: "success",
          url: "https://cdn.example.com/source-v1.mp4",
          media_type: "video",
          mime_type: "video/mp4",
          width: 1280,
          height: 720,
          duration_ms: 5000,
          file_size: 1048576,
        },
      ],
    ]);
    assetMediaStore = [
      { asset_id: ASSET_OWNED, media_id: MEDIA_IMG_SRC, version_number: 1, role: "output", is_primary: true },
      { asset_id: ASSET_VIDEO, media_id: MEDIA_VID_SRC, version_number: 1, role: "output", is_primary: true },
    ];
    characterMediaStore = [];
    reserveCalls = [];
    rollbackCalls = [];
    dispatchCalls = [];
    removedJobIds = [];
    failedOpsCalls = [];
    resolveProjectCalls = [];
    nextReserveError = null;
    nextDispatchError = null;
    nextRollbackError = null;
    nextCreateDuplicateKey = null;

    const locks = new Map();
    mockRedisLock = {
      status: "ready",
      locks,
      async set(key, val, _px, _ttl, nx) {
        if (nx === "NX" && locks.has(key)) return null;
        locks.set(key, val);
        return "OK";
      },
      async eval(_script, _numKeys, key, val) {
        if (locks.get(key) === val) {
          locks.delete(key);
          return 1;
        }
        return 0;
      },
    };

    const { service } = createHarnessService();
    configureGeneration({ generationV1Service: service });
  });

  it("POST /v1/generations returns 202 Accepted + Location header, holds credits first, persists row, and enqueues BullMQ job", async () => {
    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        Authorization: "Bearer token-user-a",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "nano_banana_2_1",
        input: { prompt: "A serene alpine lake at dusk", aspect_ratio: "16:9", resolution: "2k" },
        metadata: { scene: "opening" },
      }),
    });

    assert.equal(res.status, 202);
    const body = await res.json();
    const gen = body.data;
    assert.ok(gen.id);
    assert.equal(res.headers.get("location"), `/v1/generations/${gen.id}`);
    assert.equal(gen.status, "queued");
    assert.equal(gen.model, "nano_banana_2_1");
    assert.equal(gen.modality, "image");
    assert.equal(gen.operation, "generate");
    assert.equal(gen.project_id, PROJ_DEFAULT);
    assert.ok(gen.asset_id);
    assert.ok(gen.media_id);
    assert.equal(gen.credits_held, 19); // 1 LLM + 18 (2k nano_banana_2_1)
    assert.equal(gen.poll_url, `/v1/generations/${gen.id}`);
    assert.deepEqual(gen.metadata, { scene: "opening" });

    assert.equal(reserveCalls.length, 1);
    assert.equal(reserveCalls[0].amount, 19);
    assert.equal(reserveCalls[0].referenceId, `gen:${gen.id}`);
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0].jobId, `usecase-${gen.id}`);
    assert.equal(dispatchCalls[0].generationId, gen.id);
    assert.equal(dispatchCalls[0].billingReferenceId, `gen:${gen.id}`);
    assert.equal(dispatchCalls[0].creditsHeld, 19);
    assert.deepEqual(dispatchCalls[0].serverContext.mediaIds, [gen.media_id]);
    assert.equal(resolveProjectCalls.length, 1);
  });

  it("POST /v1/generations returns 402 insufficient_credits with shortfall details and writes ZERO orphan asset/media/generation rows", async () => {
    nextReserveError = new BillingInsufficientFundsError(11, 3);
    const initialAssetCount = assetsStore.size;
    const initialMediaCount = mediaStore.size;

    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        Authorization: "Bearer token-user-a",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "nano_banana_2_1",
        input: { prompt: "Insufficient balance test" },
      }),
    });

    assert.equal(res.status, 402);
    const body = await res.json();
    assert.equal(body.error.type, "billing_error");
    assert.equal(body.error.code, "insufficient_credits");
    assert.deepEqual(body.error.details, {
      required_credits: 11,
      available_credits: 3,
      shortfall_credits: 8,
      currency: "credits",
    });

    // Strict zero-orphan guarantee
    assert.equal(assetsStore.size, initialAssetCount, "ZERO asset rows written on 402");
    assert.equal(mediaStore.size, initialMediaCount, "ZERO media rows written on 402");
    assert.equal(generationsStore.size, 0, "ZERO generation rows written on 402");
    assert.equal(dispatchCalls.length, 0, "ZERO BullMQ jobs enqueued on 402");
  });

  it("POST /v1/generations returns 503 queue_dispatch_failed with synchronous hold rollback, failed placeholder & failed generation row", async () => {
    nextDispatchError = new Error("Redis ECONNREFUSED 10.0.0.1:6379");

    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        Authorization: "Bearer token-user-a",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "nano_banana_2_1",
        input: { prompt: "Dispatch failure rollback test" },
      }),
    });

    assert.equal(res.status, 503);
    assert.ok(res.headers.get("retry-after"));
    const body = await res.json();
    assert.equal(body.error.type, "upstream_error");
    assert.equal(body.error.code, "queue_dispatch_failed");
    assert.equal(body.error.retryable, true);
    assert.doesNotMatch(body.error.message, /ECONNREFUSED|10\.0\.0\.1|redis/i);

    assert.equal(reserveCalls.length, 1);
    assert.equal(rollbackCalls.length, 1);
    assert.equal(rollbackCalls[0], reserveCalls[0].referenceId);

    const [savedGen] = [...generationsStore.values()];
    assert.equal(savedGen.status, "failed");
    assert.equal(savedGen.error_code, "queue_dispatch_failed");
    assert.equal(savedGen.credits_charged, 0);

    const createdMedia = mediaStore.get(savedGen.media_ids[0]);
    assert.equal(createdMedia.status, "failed");
  });

  it("POST /v1/generations records ROLLBACK in failedOpsService if rollback fails during dispatch compensation", async () => {
    nextDispatchError = new Error("BullMQ unavailable");
    nextRollbackError = new Error("Wallet DB timeout");

    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        Authorization: "Bearer token-user-a",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "nano_banana_2_1",
        input: { prompt: "Failed rollback recording test" },
      }),
    });

    assert.equal(res.status, 503);
    assert.equal(failedOpsCalls.length, 1);
    assert.equal(failedOpsCalls[0].operationType, "ROLLBACK");
    assert.equal(failedOpsCalls[0].referenceId, reserveCalls[0].referenceId);
    assert.equal(failedOpsCalls[0].userId, USER_A);
  });

  it("POST /v1/generations supports asset_id in-place v2+ edit with Redis edit lock and 409 conflict guard", async () => {
    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        Authorization: "Bearer token-user-a",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        operation: "image_edit",
        asset_id: ASSET_OWNED,
        input: { prompt: "Change background to starry night" },
      }),
    });

    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.data.asset_id, ASSET_OWNED);
    assert.equal(body.data.model, "nano_banana_2_1");
    assert.equal(body.data.operation, "image_edit");
    assert.equal(dispatchCalls[0].useCaseId, "image-edit-v3");

    const versions = assetMediaStore.filter((l) => l.asset_id === ASSET_OWNED);
    assert.equal(versions.length, 2);
    assert.equal(versions[1].version_number, 2);
    assert.equal(versions[1].parent_media_id, MEDIA_IMG_SRC);
    assert.equal(versions[1].is_primary, true);
    assert.equal(mockRedisLock.locks.size, 0, "Edit lock must be released after intake");

    // Pre-hold Redis lock to simulate concurrent in-flight edit race
    mockRedisLock.locks.set(`lock:workflow-edit:${ASSET_OWNED}`, "other-request-token");
    const lockedRes = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        Authorization: "Bearer token-user-a",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        operation: "relight",
        asset_id: ASSET_OWNED,
        input: { light_type: "soft", brightness: 75 },
      }),
    });
    assert.equal(lockedRes.status, 409);
    const lockedBody = await lockedRes.json();
    assert.equal(lockedBody.error.code, "edit_already_in_progress");
    assert.equal(reserveCalls.length, 1, "Must reject 409 BEFORE reserving credits");
  });

  it("POST /v1/generations handles Postgres 23505 DB idempotency conflict by rolling back duplicate hold & replaying existing generation", async () => {
    const existingGenId = randomUUID();
    generationsStore.set(existingGenId, {
      id: existingGenId,
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      asset_id: ASSET_OWNED,
      media_ids: [MEDIA_IMG_SRC],
      model: "nano_banana_2_1",
      modality: "image",
      operation: "generate",
      workflow_id: "image-generation-v3",
      status: "queued",
      credits_held: 11,
      credits_charged: 0,
      billing_reference_id: `gen:${existingGenId}`,
      idempotency_key: "idem-race-key-001",
      webhook_url: null,
      metadata: { origin: "first-request" },
      created_at: "2026-12-18T10:00:00.000Z",
    });

    nextCreateDuplicateKey = "idem-race-key-001";

    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        Authorization: "Bearer token-user-a",
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-race-key-001",
      },
      body: JSON.stringify({
        model: "nano_banana_2_1",
        input: { prompt: "Idempotent race prompt" },
      }),
    });

    assert.equal(res.status, 202);
    assert.equal(res.headers.get("idempotency-replayed"), "true");
    assert.equal(res.headers.get("location"), `/v1/generations/${existingGenId}`);
    const body = await res.json();
    assert.equal(body.data.id, existingGenId);
    assert.deepEqual(body.data.metadata, { origin: "first-request" });

    // Duplicate hold rolled back, zero BullMQ job dispatched
    assert.equal(reserveCalls.length, 1);
    assert.equal(rollbackCalls.length, 1);
    assert.equal(rollbackCalls[0], reserveCalls[0].referenceId);
    assert.equal(dispatchCalls.length, 0);
  });

  it("POST /v1/generations rejects internal/systemOnly models (404), locked model overrides (400), raw URLs (400), and foreign resources (404)", async () => {
    // 1. systemOnly/internal model -> 404 model_not_found
    const internalRes = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-a", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-3.1-flash-lite", input: { prompt: "hi" } }),
    });
    assert.equal(internalRes.status, 404);
    assert.equal((await internalRes.json()).error.code, "model_not_found");

    // 2. unknown model -> 404 model_not_found
    const unknownRes = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-a", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "nonexistent_model_999", input: { prompt: "hi" } }),
    });
    assert.equal(unknownRes.status, 404);
    assert.equal((await unknownRes.json()).error.code, "model_not_found");

    // 3. guided studio op rejects different model -> 400 model_locked
    const lockedModelRes = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-a", "Content-Type": "application/json" },
      body: JSON.stringify({
        operation: "relight",
        model: "gpt_image_2",
        asset_id: ASSET_OWNED,
        input: { light_type: "soft", brightness: 60 },
      }),
    });
    assert.equal(lockedModelRes.status, 400);
    assert.equal((await lockedModelRes.json()).error.code, "model_locked");

    // 4. raw HTTP(S) URL in input -> 400 direct_url_not_allowed
    const rawUrlRes = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-a", "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "nano_banana_2_1",
        input: { prompt: "edit", input_image: "https://evil.example.com/ssrf.png" },
      }),
    });
    assert.equal(rawUrlRes.status, 400);
    assert.equal((await rawUrlRes.json()).error.code, "direct_url_not_allowed");

    // 5. foreign asset_id -> 404 (zero credit hold)
    const foreignRes = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-a", "Content-Type": "application/json" },
      body: JSON.stringify({
        operation: "image_edit",
        asset_id: ASSET_FOREIGN,
        input: { prompt: "steal" },
      }),
    });
    assert.equal(foreignRes.status, 404);
    assert.equal(reserveCalls.length, 0);
  });

  it("POST /v1/generations supports character_sheet operation linked directly to character_media without creating an asset", async () => {
    const initialAssetCount = assetsStore.size;
    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-a", "Content-Type": "application/json" },
      body: JSON.stringify({
        operation: "character_sheet",
        character_id: CHAR_OWNED,
        input: { prompt: "3-view turnaround sheet of Aria in neo-tokyo rain" },
      }),
    });

    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.data.operation, "character_sheet");
    assert.equal(body.data.model, "gpt_image_2");
    assert.equal(body.data.asset_id, null);
    assert.equal(body.data.character_id, CHAR_OWNED);
    assert.equal(assetsStore.size, initialAssetCount, "character_sheet must not create an asset row");
    assert.equal(characterMediaStore.length, 1);
    assert.equal(characterMediaStore[0].characterId, CHAR_OWNED);
    assert.equal(characterMediaStore[0].role, "sheet");
    assert.equal(dispatchCalls[0].useCaseId, "character-sheet-v3");
  });

  it("GET /v1/generations/:id sets Cache-Control: no-store, Retry-After: 2 for in-flight, hydrates outputs/usage/timing/error, and returns 404 for foreign", async () => {
    const queuedId = randomUUID();
    const succeededId = randomUUID();
    const failedId = randomUUID();
    const completedMediaId = randomUUID();

    mediaStore.set(completedMediaId, {
      id: completedMediaId,
      status: "success",
      url: "https://cdn.example.com/final-output.png",
      media_type: "image",
      mime_type: "image/png",
      width: 1920,
      height: 1080,
      file_size: 512000,
      duration_ms: null,
      thumbnail_url: "https://cdn.example.com/thumb.png",
    });
    assetMediaStore.push({
      asset_id: ASSET_OWNED,
      media_id: completedMediaId,
      version_number: 2,
      role: "edit",
      is_primary: true,
    });

    generationsStore.set(queuedId, {
      id: queuedId,
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      asset_id: ASSET_OWNED,
      media_ids: [],
      model: "nano_banana_2_1",
      modality: "image",
      operation: "generate",
      workflow_id: "image-generation-v3",
      status: "processing",
      credits_held: 11,
      credits_charged: 0,
      created_at: "2026-12-18T10:00:00.000Z",
      started_at: "2026-12-18T10:00:01.500Z",
      completed_at: null,
      metadata: { job: 1 },
    });

    generationsStore.set(succeededId, {
      id: succeededId,
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      asset_id: ASSET_OWNED,
      media_ids: [completedMediaId],
      model: "nano_banana_2_1",
      modality: "image",
      operation: "edit",
      workflow_id: "image-edit-v3",
      status: "succeeded",
      credits_held: 11,
      credits_charged: 11,
      created_at: "2026-12-18T10:00:00.000Z",
      started_at: "2026-12-18T10:00:02.000Z",
      completed_at: "2026-12-18T10:00:12.000Z",
      metadata: { tag: "final" },
    });

    generationsStore.set(failedId, {
      id: failedId,
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      asset_id: ASSET_OWNED,
      media_ids: [],
      model: "veo_3_1",
      modality: "video",
      operation: "generate",
      workflow_id: "video-generation-v3",
      status: "failed",
      credits_held: 181,
      credits_charged: 0,
      error_code: "CONTENT_SAFETY_VIOLATION",
      error_message: "Your prompt violates our content safety policy.",
      created_at: "2026-12-18T10:00:00.000Z",
      started_at: "2026-12-18T10:00:01.000Z",
      completed_at: "2026-12-18T10:00:03.000Z",
      metadata: {},
    });

    // 1. Processing -> Cache-Control: no-store + Retry-After: 2
    const procRes = await fetch(`${baseUrl}/v1/generations/${queuedId}`, {
      headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(procRes.status, 200);
    assert.equal(procRes.headers.get("cache-control"), "no-store");
    assert.equal(procRes.headers.get("retry-after"), "2");
    const procBody = await procRes.json();
    assert.equal(procBody.data.status, "processing");
    assert.deepEqual(procBody.data.outputs, []);
    assert.equal(procBody.data.timing.queue_ms, 1500);
    assert.equal(procBody.data.timing.execution_ms, null);
    assert.equal(procBody.data.error, null);

    // 2. Succeeded -> hydrated outputs[], usage, timing, NO Retry-After
    const okRes = await fetch(`${baseUrl}/v1/generations/${succeededId}`, {
      headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("cache-control"), "no-store");
    assert.equal(okRes.headers.get("retry-after"), null);
    const okBody = await okRes.json();
    assert.equal(okBody.data.outputs.length, 1);
    assert.deepEqual(okBody.data.outputs[0], {
      media_id: completedMediaId,
      asset_id: ASSET_OWNED,
      url: "https://cdn.example.com/final-output.png",
      media_type: "image",
      mime_type: "image/png",
      width: 1920,
      height: 1080,
      aspect_ratio: "16:9",
      file_size: 512000,
      version_number: 2,
      duration_ms: null,
      thumbnail_url: "https://cdn.example.com/thumb.png",
    });
    assert.deepEqual(okBody.data.usage, {
      credits_held: 11,
      credits_charged: 11,
      currency: "credits",
    });
    assert.deepEqual(okBody.data.timing, {
      created_at: "2026-12-18T10:00:00.000Z",
      started_at: "2026-12-18T10:00:02.000Z",
      completed_at: "2026-12-18T10:00:12.000Z",
      queue_ms: 2000,
      execution_ms: 10000,
      total_ms: 12000,
    });
    assert.equal(okBody.data.error, null);

    // 3. Failed -> credits_refunded + error object
    const failRes = await fetch(`${baseUrl}/v1/generations/${failedId}`, {
      headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(failRes.status, 200);
    const failBody = await failRes.json();
    assert.deepEqual(failBody.data.usage, {
      credits_held: 181,
      credits_charged: 0,
      credits_refunded: 181,
      currency: "credits",
    });
    assert.deepEqual(failBody.data.error, {
      code: "content_safety_violation",
      message: "Your prompt violates our content safety policy.",
      retryable: false,
    });

    // 4. Foreign user -> 404 generation_not_found
    const foreignRes = await fetch(`${baseUrl}/v1/generations/${succeededId}`, {
      headers: { Authorization: "Bearer token-user-b" },
    });
    assert.equal(foreignRes.status, 404);
    assert.equal((await foreignRes.json()).error.code, "generation_not_found");
  });

  it("GET /v1/generations supports keyset cursor pagination, project_id='default', and status/modality/model filters", async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    generationsStore.set(ids[0], {
      id: ids[0],
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      asset_id: ASSET_OWNED,
      media_ids: [],
      model: "nano_banana_2_1",
      modality: "image",
      operation: "generate",
      workflow_id: "image-generation-v3",
      status: "succeeded",
      credits_held: 11,
      credits_charged: 11,
      created_at: "2026-12-18T12:00:00.000Z",
    });
    generationsStore.set(ids[1], {
      id: ids[1],
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      asset_id: ASSET_OWNED,
      media_ids: [],
      model: "nano_banana_2_1",
      modality: "image",
      operation: "generate",
      workflow_id: "image-generation-v3",
      status: "succeeded",
      credits_held: 11,
      credits_charged: 11,
      created_at: "2026-12-18T11:00:00.000Z",
    });
    generationsStore.set(ids[2], {
      id: ids[2],
      user_id: USER_A,
      project_id: PROJ_CUSTOM,
      asset_id: ASSET_VIDEO,
      media_ids: [],
      model: "veo_3_1",
      modality: "video",
      operation: "generate",
      workflow_id: "video-generation-v3",
      status: "queued",
      credits_held: 181,
      credits_charged: 0,
      created_at: "2026-12-18T10:00:00.000Z",
    });

    // Page 1 (limit=1, project_id=default)
    const p1Res = await fetch(`${baseUrl}/v1/generations?project_id=default&status=succeeded&limit=1`, {
      headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(p1Res.status, 200);
    const p1 = await p1Res.json();
    assert.equal(p1.data.length, 1);
    assert.equal(p1.data[0].id, ids[0]);
    assert.equal(p1.meta.has_more, true);
    assert.ok(p1.meta.next_cursor);

    // Page 2 using next_cursor
    const p2Res = await fetch(
      `${baseUrl}/v1/generations?project_id=default&status=succeeded&limit=1&cursor=${encodeURIComponent(p1.meta.next_cursor)}`,
      { headers: { Authorization: "Bearer token-user-a" } }
    );
    assert.equal(p2Res.status, 200);
    const p2 = await p2Res.json();
    assert.equal(p2.data.length, 1);
    assert.equal(p2.data[0].id, ids[1]);
    assert.equal(p2.meta.has_more, false);
    assert.equal(p2.meta.next_cursor, null);

    // User-wide filter by modality=video
    const vidRes = await fetch(`${baseUrl}/v1/generations?modality=video&model=veo_3_1`, {
      headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(vidRes.status, 200);
    const vidBody = await vidRes.json();
    assert.equal(vidBody.data.length, 1);
    assert.equal(vidBody.data[0].id, ids[2]);

    // Foreign project_id -> 404
    const foreignProjRes = await fetch(`${baseUrl}/v1/generations?project_id=${PROJ_FOREIGN}`, {
      headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(foreignProjRes.status, 404);
  });

  it("POST /v1/generations/:id/cancel transitions queued -> canceled + removes job + refunds credits, and rejects processing/succeeded with 409", async () => {
    const queuedId = randomUUID();
    const pendingMediaId = randomUUID();
    const processingId = randomUUID();
    const succeededId = randomUUID();

    mediaStore.set(pendingMediaId, { id: pendingMediaId, status: "processing", url: null });
    generationsStore.set(queuedId, {
      id: queuedId,
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      asset_id: ASSET_OWNED,
      media_ids: [pendingMediaId],
      model: "nano_banana_2_1",
      modality: "image",
      operation: "generate",
      workflow_id: "image-generation-v3",
      status: "queued",
      credits_held: 11,
      credits_charged: 0,
      billing_reference_id: `gen:${queuedId}`,
      created_at: "2026-12-18T10:00:00.000Z",
    });
    generationsStore.set(processingId, {
      id: processingId,
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      media_ids: [],
      model: "nano_banana_2_1",
      modality: "image",
      operation: "generate",
      workflow_id: "image-generation-v3",
      status: "processing",
      credits_held: 11,
      credits_charged: 0,
      billing_reference_id: `gen:${processingId}`,
      created_at: "2026-12-18T10:00:00.000Z",
    });
    generationsStore.set(succeededId, {
      id: succeededId,
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      media_ids: [],
      model: "nano_banana_2_1",
      modality: "image",
      operation: "generate",
      workflow_id: "image-generation-v3",
      status: "succeeded",
      credits_held: 11,
      credits_charged: 11,
      billing_reference_id: `gen:${succeededId}`,
      created_at: "2026-12-18T10:00:00.000Z",
    });

    // 1. Cancel queued -> 200 canceled + BullMQ remove + rollbackCredits + placeholder failed
    const cancelRes = await fetch(`${baseUrl}/v1/generations/${queuedId}/cancel`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(cancelRes.status, 200);
    const cancelBody = await cancelRes.json();
    assert.equal(cancelBody.data.status, "canceled");
    assert.equal(cancelBody.data.usage.credits_refunded, 11);
    assert.equal(cancelBody.data.usage.credits_charged, 0);
    assert.deepEqual(removedJobIds, [`usecase-${queuedId}`]);
    assert.deepEqual(rollbackCalls, [`gen:${queuedId}`]);
    assert.equal(mediaStore.get(pendingMediaId).status, "failed");
    assert.equal(mediaStore.get(pendingMediaId).error_message, "Canceled by user");

    // 2. Cancel processing -> 409 generation_not_cancelable
    const procRes = await fetch(`${baseUrl}/v1/generations/${processingId}/cancel`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(procRes.status, 409);
    assert.equal((await procRes.json()).error.code, "generation_not_cancelable");

    // 3. Cancel succeeded -> 409 generation_not_cancelable
    const okRes = await fetch(`${baseUrl}/v1/generations/${succeededId}/cancel`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-a" },
    });
    assert.equal(okRes.status, 409);
    assert.equal((await okRes.json()).error.code, "generation_not_cancelable");

    // 4. Cancel foreign -> 404 generation_not_found
    const foreignRes = await fetch(`${baseUrl}/v1/generations/${processingId}/cancel`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-b" },
    });
    assert.equal(foreignRes.status, 404);
  });

  it("POST /v1/generations/:id/cancel returns 409 generation_not_cancelable without rollback if markCanceled loses race to worker", async () => {
    const racedId = randomUUID();
    generationsStore.set(racedId, {
      id: racedId,
      user_id: USER_A,
      project_id: PROJ_DEFAULT,
      media_ids: [],
      model: "nano_banana_2_1",
      modality: "image",
      operation: "generate",
      workflow_id: "image-generation-v3",
      status: "queued",
      credits_held: 11,
      credits_charged: 0,
      billing_reference_id: `gen:${racedId}`,
      created_at: "2026-12-18T10:00:00.000Z",
    });

    const { generationRepo, service } = createHarnessService();
    generationRepo.markCanceled = async () => null; // Worker won the race
    configureGeneration({ generationV1Service: service });

    const res = await fetch(`${baseUrl}/v1/generations/${racedId}/cancel`, {
      method: "POST",
      headers: { Authorization: "Bearer token-user-a" },
    });

    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, "generation_not_cancelable");
    assert.equal(rollbackCalls.length, 0);
    assert.equal(removedJobIds.length, 0);
  });

  it("POST /v1/generations routes all canonical standard, guided studio, and specialized operations cleanly", async () => {
    const scenarios = [
      {
        label: "video generate",
        body: { model: "veo_3_1", input: { prompt: "ocean drone shot" } },
        expect: { operation: "generate", modality: "video", model: "veo_3_1", workflowId: "video-generation-v3" },
      },
      {
        label: "relight",
        body: { operation: "relight", asset_id: ASSET_OWNED, input: { light_type: "hard", brightness: 70 } },
        expect: { operation: "relight", modality: "image", model: "nano_banana_2_1", workflowId: "image-relight-v3" },
      },
      {
        label: "angles",
        body: { operation: "angles", asset_id: ASSET_OWNED, input: { rotation: 30, tilt: 15 } },
        expect: { operation: "angles", modality: "image", model: "nano_banana_2_1", workflowId: "image-angles-v3" },
      },
      {
        label: "remove_background",
        body: { operation: "remove_background", asset_id: ASSET_OWNED },
        expect: { operation: "remove_background", modality: "image", model: "bria_remove_background_2_0", workflowId: "image-remove-background-v3" },
      },
      {
        label: "image upscale",
        body: { model: "topaz_upscale_image_precision", asset_id: ASSET_OWNED, input: { scale_factor: 2 } },
        expect: { operation: "upscale", modality: "image", model: "topaz_upscale_image_precision", workflowId: "image-upscale-v3" },
      },
      {
        label: "motion_control",
        body: { model: "kling_2_6_motion_control_pro", input: { input_image: MEDIA_IMG_SRC, input_video: MEDIA_VID_SRC } },
        expect: { operation: "motion_control", modality: "video", model: "kling_2_6_motion_control_pro", workflowId: "motion-control-v3" },
      },
      {
        label: "image_layers",
        body: { model: "seedream_5_5_layers", asset_id: ASSET_OWNED, input: { prompt: "split foreground" } },
        expect: { operation: "image_layers", modality: "image", model: "seedream_5_5_layers", workflowId: "image-layers-v3" },
      },
      {
        label: "ads_studio",
        body: { model: "ads_studio", input: { prompt: "luxury watch campaign" } },
        expect: { operation: "ads_studio", modality: "image", model: "ads_studio", workflowId: "ads-studio-v3" },
      },
      {
        label: "cinema_studio",
        body: { model: "cinema_studio_4", input: { prompt: "slow dolly through rain" } },
        expect: { operation: "cinema_studio", modality: "video", model: "cinema_studio_4", workflowId: "cinema-studio-v3" },
      },
      {
        label: "video edit",
        body: { model: "runway_aleph_2", asset_id: ASSET_VIDEO, input: { prompt: "add snow" } },
        expect: { operation: "edit", modality: "video", model: "runway_aleph_2", workflowId: "video-edit-v3" },
      },
    ];

    for (const sc of scenarios) {
      // Reset primary media status to completed so repeated in-place edits on ASSET_OWNED/ASSET_VIDEO succeed cleanly
      assetMediaStore = [
        { asset_id: ASSET_OWNED, media_id: MEDIA_IMG_SRC, version_number: 1, role: "output", is_primary: true },
        { asset_id: ASSET_VIDEO, media_id: MEDIA_VID_SRC, version_number: 1, role: "output", is_primary: true },
      ];
      const beforeDispatchLen = dispatchCalls.length;
      const res = await fetch(`${baseUrl}/v1/generations`, {
        method: "POST",
        headers: { Authorization: "Bearer token-user-a", "Content-Type": "application/json" },
        body: JSON.stringify(sc.body),
      });
      const body = await res.json();
      assert.equal(res.status, 202, `${sc.label} expected 202, got ${res.status}: ${JSON.stringify(body)}`);
      assert.equal(body.data.operation, sc.expect.operation, sc.label);
      assert.equal(body.data.modality, sc.expect.modality, sc.label);
      assert.equal(body.data.model, sc.expect.model, sc.label);
      assert.ok(body.data.credits_held > 0, `${sc.label} must hold positive credits`);
      const dispatched = dispatchCalls[beforeDispatchLen];
      assert.equal(dispatched.useCaseId || dispatched.workflow?.id, sc.expect.workflowId, sc.label);
    }
  });
});

// ── 4. Worker Real Two-Phase Billing Lifecycle & Dispatch removeJob ──────────

describe("P2-T5 — useCaseWorker Real Two-Phase Billing Hold/Settle/Rollback & Heartbeat", () => {
  it("marks processing, fires extendHold heartbeat during execution, clears interval, settles credits, and marks generation succeeded", async () => {
    const generationId = randomUUID();
    const billingRef = `gen:${generationId}`;
    const events = [];
    const extendCalls = [];

    const mockGenRepo = {
      async markProcessing(id, opts) {
        events.push({ op: "markProcessing", id, startedAt: opts.startedAt });
        return { id, status: "processing" };
      },
      async markSucceeded(id, opts) {
        events.push({ op: "markSucceeded", id, creditsCharged: opts.creditsCharged });
        return { id, status: "succeeded" };
      },
      async markFailed(id, opts) {
        events.push({ op: "markFailed", id, ...opts });
        return { id, status: "failed" };
      },
    };

    const fakeEngineFactory = () => ({
      async runWorkflow() {
        events.push({ op: "runWorkflow.start" });
        await new Promise((resolve) => setTimeout(resolve, 65));
        events.push({ op: "runWorkflow.end" });
        return { status: "completed", workflowId: "image-generation-v3" };
      },
    });

    const job = {
      id: `usecase-${generationId}`,
      data: {
        useCaseId: "image-generation-v3",
        userId: USER_A,
        executionId: generationId,
        generationId,
        billingReferenceId: billingRef,
        creditsHeld: 19,
        input: { prompt: "Long-running job" },
        serverContext: {
          assetId: ASSET_OWNED,
          mediaIds: [MEDIA_IMG_SRC],
          generationId,
          billingReferenceId: billingRef,
          creditsHeld: 19,
        },
      },
    };

    const res = await processUseCaseJob(job, {
      engineFactory: fakeEngineFactory,
      generationRepo: mockGenRepo,
      settleCredits: async (ref) => {
        events.push({ op: "settleCredits", ref });
        return { settled: true, referenceId: ref };
      },
      rollbackCredits: async (ref) => {
        events.push({ op: "rollbackCredits", ref });
      },
      extendHold: async (ref, ttl) => {
        extendCalls.push({ ref, ttl });
      },
      heartbeatIntervalMs: 20,
    });

    assert.equal(res.status, "completed");
    assert.ok(extendCalls.length >= 2, `Expected extendHold heartbeat to fire >= 2 times, got ${extendCalls.length}`);
    assert.equal(extendCalls[0].ref, billingRef);
    assert.equal(extendCalls[0].ttl, 300);

    // Ensure heartbeat timer was cleared in finally (no further calls after job completion)
    const countAfterFinish = extendCalls.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(extendCalls.length, countAfterFinish, "Heartbeat interval must be cleared in finally");

    assert.deepEqual(
      events.map((e) => e.op),
      ["markProcessing", "runWorkflow.start", "runWorkflow.end", "settleCredits", "markSucceeded"]
    );
    assert.equal(events[3].ref, billingRef);
    assert.equal(events[4].creditsCharged, 19);
  });

  it("records failed COMMIT in failedOpsService when settleCredits throws after workflow success", async () => {
    const generationId = randomUUID();
    const billingRef = `gen:${generationId}`;
    const failedOps = [];
    const succeededCalls = [];

    const job = {
      id: `usecase-${generationId}`,
      data: {
        useCaseId: "image-generation-v3",
        userId: USER_A,
        generationId,
        billingReferenceId: billingRef,
        creditsHeld: 11,
        input: { prompt: "Settle failure test" },
        serverContext: { mediaIds: [MEDIA_IMG_SRC], generationId, billingReferenceId: billingRef, creditsHeld: 11 },
      },
    };

    await processUseCaseJob(job, {
      engineFactory: () => ({ async runWorkflow() { return { status: "completed" }; } }),
      generationRepo: {
        markProcessing: async () => ({ id: generationId, status: "processing" }),
        markSucceeded: async (id, opts) => { succeededCalls.push({ id, ...opts }); return { id, status: "succeeded" }; },
      },
      failedOpsService: { record: async (op) => failedOps.push(op) },
      settleCredits: async () => { throw new Error("Supabase transient error"); },
      extendHold: async () => {},
    });

    assert.equal(failedOps.length, 1);
    assert.equal(failedOps[0].operationType, "COMMIT");
    assert.equal(failedOps[0].referenceId, billingRef);
    assert.equal(failedOps[0].amount, 11);
    assert.equal(succeededCalls.length, 1);
    assert.equal(succeededCalls[0].creditsCharged, 11);
  });

  it("rolls back credits and marks generation failed on execution failure without double-rollback in handleUseCaseWorkerFailure", async () => {
    const generationId = randomUUID();
    const billingRef = `gen:${generationId}`;
    const rollbacks = [];
    const markedFailed = [];
    const mediaFailures = [];
    const origMediaRepo = getMediaRepository();

    configureMedia({
      mediaRepo: {
        updateFields: async (mediaId, patch) => {
          mediaFailures.push({ mediaId, ...patch });
          return { id: mediaId, ...patch };
        },
      },
    });

    const mockGenRepo = {
      markProcessing: async () => ({ id: generationId, status: "processing" }),
      markFailed: async (id, opts) => {
        markedFailed.push({ id, ...opts });
        return { id, status: "failed" };
      },
    };

    const job = {
      id: `usecase-${generationId}`,
      data: {
        useCaseId: "image-generation-v3",
        userId: USER_A,
        generationId,
        billingReferenceId: billingRef,
        creditsHeld: 11,
        input: { prompt: "Provider error" },
        serverContext: { mediaIds: [MEDIA_IMG_SRC], generationId, billingReferenceId: billingRef, creditsHeld: 11 },
      },
    };

    let thrownErr = null;
    try {
      try {
        await processUseCaseJob(job, {
          engineFactory: ({ onFailure }) => ({
            async runWorkflow() {
              const err = new Error("Upstream provider 502");
              err.code = "GENERATION_UPSTREAM_ERROR";
              err.errorReport = { code: "GENERATION_UPSTREAM_ERROR" };
              await onFailure({ serverContext: job.data.serverContext, error: err });
              throw err;
            },
          }),
          generationRepo: mockGenRepo,
          rollbackCredits: async (ref) => {
            rollbacks.push(ref);
            return { rolledBack: true, referenceId: ref };
          },
          extendHold: async () => {},
        });
      } catch (err) {
        thrownErr = err;
      }

      assert.ok(thrownErr);
      assert.equal(mediaFailures.length, 1);
      assert.equal(mediaFailures[0].mediaId, MEDIA_IMG_SRC);
      assert.equal(mediaFailures[0].status, "failed");
      assert.deepEqual(rollbacks, [billingRef]);
      assert.equal(markedFailed.length, 1);
      assert.equal(markedFailed[0].id, generationId);

      // BullMQ 'failed' listener fires handleUseCaseWorkerFailure(job, thrownErr) — must NOT double-rollback
      await handleUseCaseWorkerFailure(job, thrownErr, {
        generationRepo: mockGenRepo,
        rollbackCredits: async (ref) => rollbacks.push(ref),
      });
      assert.equal(rollbacks.length, 1, "Must not double-rollback when processUseCaseJob already cleaned up");
    } finally {
      configureMedia({ mediaRepo: origMediaRepo });
    }
  });

  it("worker crash handler (handleUseCaseWorkerFailure) marks media failed, rolls back hold (with failedOpsService fallback), and marks generation failed", async () => {
    const generationId = randomUUID();
    const billingRef = `gen:${generationId}`;
    const markedFailed = [];
    const failedOps = [];
    const mediaFailures = [];
    const origMediaRepo = getMediaRepository();

    configureMedia({
      mediaRepo: {
        updateFields: async (mediaId, patch) => {
          mediaFailures.push({ mediaId, ...patch });
          return { id: mediaId, ...patch };
        },
      },
    });

    const job = {
      id: `usecase-${generationId}`,
      data: {
        useCaseId: "video-generation-v3",
        userId: USER_A,
        generationId,
        billingReferenceId: billingRef,
        creditsHeld: 181,
        input: { prompt: "Crash mid-job" },
        serverContext: { mediaIds: [MEDIA_VID_SRC], generationId, billingReferenceId: billingRef, creditsHeld: 181 },
      },
    };

    try {
      await handleUseCaseWorkerFailure(job, new Error("Worker OOM killed"), {
        generationRepo: {
          markFailed: async (id, opts) => {
            markedFailed.push({ id, ...opts });
            return { id, status: "failed" };
          },
        },
        failedOpsService: {
          record: async (op) => failedOps.push(op),
        },
        rollbackCredits: async () => {
          throw new Error("Wallet unreachable during crash cleanup");
        },
      });
    } finally {
      configureMedia({ mediaRepo: origMediaRepo });
    }

    assert.equal(mediaFailures.length, 1);
    assert.equal(mediaFailures[0].mediaId, MEDIA_VID_SRC);
    assert.equal(mediaFailures[0].status, "failed");
    assert.equal(failedOps.length, 1);
    assert.equal(failedOps[0].operationType, "ROLLBACK");
    assert.equal(failedOps[0].referenceId, billingRef);
    assert.equal(failedOps[0].amount, 181);
    assert.equal(markedFailed.length, 1);
    assert.equal(markedFailed[0].id, generationId);
  });

  it("skips execution cleanly when generation was canceled right before worker picked it up", async () => {
    const generationId = randomUUID();
    const billingRef = `gen:${generationId}`;
    let engineCalled = false;
    let settled = false;

    const result = await processUseCaseJob(
      {
        id: `usecase-${generationId}`,
        data: {
          useCaseId: "image-generation-v3",
          userId: USER_A,
          generationId,
          billingReferenceId: billingRef,
          creditsHeld: 11,
          input: { prompt: "Already canceled" },
        },
      },
      {
        engineFactory: () => ({
          async runWorkflow() {
            engineCalled = true;
            return { status: "completed" };
          },
        }),
        generationRepo: {
          markProcessing: async () => null,
          findById: async () => ({ id: generationId, status: "canceled" }),
        },
        settleCredits: async () => {
          settled = true;
        },
      }
    );

    assert.equal(result.status, "canceled");
    assert.equal(result.skipped, true);
    assert.equal(engineCalled, false);
    assert.equal(settled, false);
  });

  it("WorkflowDispatchService.removeJob removes queued jobs and handles missing jobs cleanly", async () => {
    const removed = [];
    const dispatcher = new WorkflowDispatchService({
      queue: {
        async getJob(jobId) {
          if (jobId === "usecase-gen-1") {
            return {
              id: jobId,
              async remove() {
                removed.push(jobId);
              },
            };
          }
          return null;
        },
      },
    });

    const hit = await dispatcher.removeJob("usecase-gen-1");
    assert.equal(hit.removed, true);
    assert.deepEqual(removed, ["usecase-gen-1"]);

    const miss = await dispatcher.removeJob("usecase-gen-missing");
    assert.equal(miss.removed, false);
    assert.equal(miss.reason, "not_found");
  });
});
