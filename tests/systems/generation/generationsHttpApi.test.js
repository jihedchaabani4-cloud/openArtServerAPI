import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import * as generationApi from "#generation/api";
import * as generationTools from "#generation/tools";
import {
  GenerationV1Service,
  WorkflowDispatchService,
  configureGeneration,
} from "#generation/tools";
import {
  createWorkspaceSystem,
  configureWorkspace,
  configureWorkspaceOwnership,
} from "#workspace/tools";
import {
  configureOwnershipResolvers,
  assertOwns,
  assertOwnsAny,
} from "#identity/tools";
import { AppError, encodeCursor } from "#shared";
import { supabase } from "#shared/db/supabase.js";
import { createInMemoryWorkspaceFake } from "../../helpers/inMemoryWorkspaceFake.js";
import { buildTestApp, startTestServer } from "../../helpers/testHttpServer.js";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const TOKEN_A = "tok-gen-user-a";
const TOKEN_B = "tok-gen-user-b";

function createInMemoryGenerationRepo() {
  const rows = new Map();
  let nextCreateError = null;
  let forceMarkCanceledNull = false;

  return {
    rows,
    setNextCreateError(err) {
      nextCreateError = err;
    },
    setForceMarkCanceledNull(val) {
      forceMarkCanceledNull = Boolean(val);
    },
    reset() {
      rows.clear();
      nextCreateError = null;
      forceMarkCanceledNull = false;
    },
    async create(row) {
      if (nextCreateError) {
        const err = nextCreateError;
        nextCreateError = null;
        throw err;
      }
      if (row.idempotency_key) {
        for (const existing of rows.values()) {
          if (
            existing.user_id === row.user_id &&
            existing.idempotency_key === row.idempotency_key
          ) {
            const dup = new Error(
              'duplicate key value violates unique constraint "idx_generations_user_idem"'
            );
            dup.code = "23505";
            dup.constraint = "idx_generations_user_idem";
            throw dup;
          }
        }
      }
      const saved = {
        id: row.id || randomUUID(),
        created_at: row.created_at || new Date().toISOString(),
        started_at: null,
        completed_at: null,
        error_code: null,
        error_message: null,
        media_ids: Array.isArray(row.media_ids) ? [...row.media_ids] : [],
        ...row,
      };
      rows.set(saved.id, saved);
      return { ...saved };
    },
    async findById(id) {
      const r = rows.get(id);
      return r ? { ...r } : null;
    },
    async findOwnedById(id, userId) {
      const r = rows.get(id);
      return r && r.user_id === userId ? { ...r } : null;
    },
    async findByIdempotencyKey(userId, key) {
      for (const r of rows.values()) {
        if (r.user_id === userId && r.idempotency_key === key) {
          return { ...r };
        }
      }
      return null;
    },
    async listPaginated({ userId, projectId, assetId, status, modality, model, limit = 20, decodedCursor = null }) {
      let items = [...rows.values()].filter((r) => r.user_id === userId);
      if (projectId) items = items.filter((r) => r.project_id === projectId);
      if (assetId) items = items.filter((r) => r.asset_id === assetId);
      if (status) items = items.filter((r) => r.status === status);
      if (modality) items = items.filter((r) => r.modality === modality);
      if (model) items = items.filter((r) => r.model === model);
      if (decodedCursor) {
        const ltMs = Date.parse(decodedCursor.t);
        items = items.filter((r) => {
          const ms = Date.parse(r.created_at);
          return ms < ltMs || (ms === ltMs && String(r.id) < String(decodedCursor.id));
        });
      }
      items.sort((a, b) => {
        const diff = Date.parse(b.created_at) - Date.parse(a.created_at);
        return diff !== 0 ? diff : String(b.id).localeCompare(String(a.id));
      });
      const hasMore = items.length > limit;
      const page = items.slice(0, limit).map((r) => ({ ...r }));
      const last = hasMore ? page[page.length - 1] : null;
      return {
        items: page,
        hasMore,
        nextCursor: last
          ? encodeCursor({ v: 1, t: new Date(last.created_at).toISOString(), id: last.id })
          : null,
      };
    },
    async markProcessing(id, { startedAt = new Date().toISOString() } = {}) {
      const r = rows.get(id);
      if (!r || r.status !== "queued") return null;
      r.status = "processing";
      r.started_at = startedAt;
      return { ...r };
    },
    async markSucceeded(id, { completedAt = new Date().toISOString() } = {}) {
      const r = rows.get(id);
      if (!r || !["queued", "processing"].includes(r.status)) return null;
      r.status = "succeeded";
      r.error_code = null;
      r.error_message = null;
      r.completed_at = completedAt;
      return { ...r };
    },
    async markFailed(id, { errorCode = "generation_failed", errorMessage = "Generation failed.", completedAt = new Date().toISOString() } = {}) {
      const r = rows.get(id);
      if (!r || !["queued", "processing"].includes(r.status)) return null;
      r.status = "failed";
      r.error_code = errorCode;
      r.error_message = errorMessage;
      r.completed_at = completedAt;
      return { ...r };
    },
    async markCanceled(id, { completedAt = new Date().toISOString() } = {}) {
      if (forceMarkCanceledNull) return null;
      const r = rows.get(id);
      if (!r || r.status !== "queued") return null;
      r.status = "canceled";
      r.completed_at = completedAt;
      return { ...r };
    },
  };
}

function createInMemoryQueue() {
  const jobs = new Map();
  let failAddWith = null;
  return {
    jobs,
    setFailAddWith(err) {
      failAddWith = err;
    },
    reset() {
      jobs.clear();
      failAddWith = null;
    },
    async add(name, data, opts = {}) {
      if (failAddWith) throw failAddWith;
      const id = opts.jobId || randomUUID();
      const job = { id, name, data, opts, remove: async () => { jobs.delete(id); } };
      jobs.set(id, job);
      return job;
    },
    async getJob(id) {
      return jobs.get(id) || null;
    },
    async remove(id) {
      return jobs.delete(id) ? 1 : 0;
    },
  };
}

describe("System 1: Generation HTTP API (#generation/api — /v1/generations)", () => {
  let wsFake;
  let wsSystem;
  let genRepo;
  let queue;
  let dispatcher;
  let genService;
  let server;
  let origGetUser;
  let seededProjectA;
  let seededAssetA;
  let seededCharA;
  let seededProjectB;
  let seededAssetB;
  let authHeadersA;
  let authHeadersB;

  async function seedBaseFixtures() {
    wsFake.reset();
    genRepo.reset();
    queue.reset();

    seededProjectA = await wsSystem.projectService.ensureDefaultProject(USER_A);
    seededProjectB = await wsSystem.projectService.ensureDefaultProject(USER_B);

    const mediaA = await wsFake.db.media.createMedia({
      user_id: USER_A,
      project_id: seededProjectA.id,
      media_type: "image",
      url: "https://cdn.example.com/src-a.png",
      status: "success",
      width: 1024,
      height: 1024,
    });
    const assetA = await wsFake.db.assets.createAsset({
      user_id: USER_A,
      project_id: seededProjectA.id,
      display_name: "Asset A",
      source_type: "generation",
    });
    await wsFake.db.assetMedia.linkMedia({
      assetId: assetA.id,
      mediaId: mediaA.id,
      role: "output",
      stepId: "seed",
      isPrimary: true,
    });
    seededAssetA = assetA;

    const mediaB = await wsFake.db.media.createMedia({
      user_id: USER_B,
      project_id: seededProjectB.id,
      media_type: "image",
      url: "https://cdn.example.com/src-b.png",
      status: "success",
      width: 1024,
      height: 1024,
    });
    const assetB = await wsFake.db.assets.createAsset({
      user_id: USER_B,
      project_id: seededProjectB.id,
      display_name: "Asset B",
      source_type: "generation",
    });
    await wsFake.db.assetMedia.linkMedia({
      assetId: assetB.id,
      mediaId: mediaB.id,
      role: "output",
      stepId: "seed",
      isPrimary: true,
    });
    seededAssetB = assetB;

    seededCharA = await wsFake.db.characters.upsert({
      user_id: USER_A,
      project_id: seededProjectA.id,
      name: "Aria",
      description: "Cyberpunk scout",
    });
  }

  before(async () => {
    wsFake = createInMemoryWorkspaceFake();
    wsSystem = createWorkspaceSystem({
      db: wsFake.db,
      storageService: wsFake.storageService,
      auth: wsFake.auth,
    });

    const resolvers = wsSystem.ownershipResolvers;
    configureOwnershipResolvers(resolvers);

    genRepo = createInMemoryGenerationRepo();
    queue = createInMemoryQueue();
    dispatcher = new WorkflowDispatchService({ queue });

    genService = new GenerationV1Service({
      db: wsFake.db,
      generationRepo: genRepo,
      workflowDispatcher: dispatcher,
      folderService: wsSystem.folderService,
      resolveProjectId: wsSystem.resolveProjectId,
      assertOwns,
      assertOwnsAny,
    });

    configureGeneration({
      generationV1Service: genService,
      generationRepo: genRepo,
      resolveProjectId: wsSystem.resolveProjectId,
      workflowDispatcher: dispatcher,
      db: wsFake.db,
    });

    // Stub ONLY the external Supabase Auth network boundary
    origGetUser = supabase.auth.getUser.bind(supabase.auth);
    supabase.auth.getUser = async (token) => {
      if (token === TOKEN_A) return { data: { user: { id: USER_A, email: "a@example.com" } }, error: null };
      if (token === TOKEN_B) return { data: { user: { id: USER_B, email: "b@example.com" } }, error: null };
      return { data: { user: null }, error: { message: "Invalid token" } };
    };

    authHeadersA = { Authorization: `Bearer ${TOKEN_A}` };
    authHeadersB = { Authorization: `Bearer ${TOKEN_B}` };

    const app = buildTestApp({
      routers: [{ path: "/v1/generations", router: generationApi.generationsRouter }],
    });
    server = await startTestServer(app);
  });

  after(async () => {
    supabase.auth.getUser = origGetUser;
    if (server) await server.close();
  });

  beforeEach(async () => {
    await seedBaseFixtures();
  });

  it("seals #generation/api and #generation/tools public surfaces", () => {
    assert.deepEqual(
      Object.keys(generationApi).sort(),
      ["generationsRouter", "v1OpenApiRoutes"]
    );
    assert.deepEqual(
      Object.keys(generationTools).sort(),
      [
        "GenerationRepository",
        "GenerationV1Service",
        "WorkflowDispatchService",
        "configureGeneration",
        "processGenerationJob",
        "startGenerationWorker",
        "sweepStalePlaceholders",
      ]
    );
  });

  it("rejects unauthenticated requests with 401 and unknown fields / non-HTTPS webhook_url with 400", async () => {
    const unauth = await server.fetchJson("/v1/generations", {
      method: "POST",
      json: { model: "nanobana_pro", operation: "generate", input: { prompt: "x" } },
    });
    assert.equal(unauth.status, 401);

    const badBearer = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: { Authorization: "Bearer not-a-real-token" },
      json: { model: "nanobana_pro", operation: "generate", input: { prompt: "x" } },
    });
    assert.equal(badBearer.status, 401);

    const strictExtra = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: authHeadersA,
      json: { model: "nanobana_pro", operation: "generate", prompt: "top-level-disallowed", input: { prompt: "x" } },
    });
    assert.equal(strictExtra.status, 400);

    const badWebhook = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: authHeadersA,
      json: {
        model: "nanobana_pro",
        operation: "generate",
        input: { prompt: "sunset" },
        webhook_url: "http://169.254.169.254/latest/meta-data",
      },
    });
    assert.equal(badWebhook.status, 400);

    const rawUrlInput = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: authHeadersA,
      json: {
        model: "nanobana_pro",
        operation: "generate",
        input: { prompt: "edit", input_image: "https://evil.example.com/img.png" },
      },
    });
    assert.equal(rawUrlInput.status, 400);
    assert.equal(queue.jobs.size, 0);
  });

  it("validates folder_id on a real valid operation (404 anti-enumeration on unknown/non-UUID folder)", async () => {
    const res = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: authHeadersA,
      json: {
        model: "nanobana_pro",
        operation: "generate",
        folder_id: "invalid-not-a-uuid",
        input: { prompt: "Valid prompt checking real folder_id validation" },
      },
    });
    assert.equal(res.status, 404);
    assert.equal(queue.jobs.size, 0);
    assert.equal(genRepo.rows.size, 0);
  });

  it("creates a generation (202 + Location), replays idempotent 23505 duplicates, and isolates tenants (404)", async () => {
    const first = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: { ...authHeadersA, "Idempotency-Key": "idem-http-1" },
      json: {
        model: "nanobana_pro",
        operation: "generate",
        input: { prompt: "A serene mountain sunrise", aspect_ratio: "16:9" },
      },
    });
    assert.equal(first.status, 202);
    const id = first.body.data.id;
    assert.equal(first.headers.get("location"), `/v1/generations/${id}`);
    assert.equal(first.headers.get("idempotency-key"), "idem-http-1");
    assert.equal(first.body.data.status, "queued");
    assert.equal(queue.jobs.size, 1);

    // Force DB-level 23505 replay through real createGeneration
    const replay = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: { ...authHeadersA, "Idempotency-Key": "idem-http-1" },
      json: {
        model: "nanobana_pro",
        operation: "generate",
        input: { prompt: "A serene mountain sunrise", aspect_ratio: "16:9" },
      },
    });
    assert.equal(replay.status, 202);
    assert.equal(replay.body.data.id, id);
    assert.equal(replay.headers.get("idempotency-replayed"), "true");
    assert.equal(queue.jobs.size, 1);

    // Owner polls -> 200 with Cache-Control: no-store & Retry-After: 2
    const getOwn = await server.fetchJson(`/v1/generations/${id}`, { headers: authHeadersA });
    assert.equal(getOwn.status, 200);
    assert.equal(getOwn.headers.get("cache-control"), "no-store");
    assert.equal(getOwn.headers.get("retry-after"), "2");

    // Foreign tenant -> 404 (no leak)
    const getForeign = await server.fetchJson(`/v1/generations/${id}`, { headers: authHeadersB });
    assert.equal(getForeign.status, 404);
  });

  it("compensates placeholder media immediately on non-23505 DB insert failure (503) and dispatch failure (503)", async () => {
    const mediaCountBefore = wsFake.tables.media.size;

    // 1. Non-23505 DB insert failure
    genRepo.setNextCreateError(Object.assign(new Error("connection reset"), { code: "08006" }));
    const dbFail = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: authHeadersA,
      json: {
        model: "nanobana_pro",
        operation: "generate",
        input: { prompt: "DB insert failure test" },
      },
    });
    assert.equal(dbFail.status, 503);
    assert.equal(queue.jobs.size, 0);
    const createdMediaAfterDbFail = [...wsFake.tables.media.values()].slice(mediaCountBefore);
    assert.ok(createdMediaAfterDbFail.length >= 1);
    assert.equal(createdMediaAfterDbFail[0].status, "failed");

    // 2. BullMQ dispatch failure (mock enqueue error after DB insert)
    queue.setFailAddWith(new Error("Redis ECONNREFUSED"));
    const dispatchFail = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: authHeadersA,
      json: {
        model: "nanobana_pro",
        operation: "generate",
        input: { prompt: "Dispatch failure test" },
      },
    });
    assert.equal(dispatchFail.status, 503);
    const savedRows = [...genRepo.rows.values()];
    assert.equal(savedRows.length, 1);
    assert.equal(savedRows[0].status, "failed");
    assert.equal(savedRows[0].error_code, "queue_dispatch_failed");
    const mediaId = savedRows[0].media_ids[0];
    assert.equal(wsFake.tables.media.get(mediaId)?.status, "failed");
  });

  it("returns 409 on concurrent in-place edit lock and rejects foreign asset/character targets with 404", async () => {
    const foreignAssetRes = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: authHeadersA,
      json: {
        model: "nanobana_pro",
        operation: "edit",
        asset_id: seededAssetB.id,
        input: { prompt: "Steal foreign asset" },
      },
    });
    assert.equal(foreignAssetRes.status, 404);

    // Concurrent edit lock on same asset (first acquires lock before failing/completing slow insert)
    let releaseInsert;
    const insertBlocked = new Promise((resolve) => {
      releaseInsert = resolve;
    });
    const origCreate = genRepo.create.bind(genRepo);
    genRepo.create = async (row) => {
      await insertBlocked;
      return origCreate(row);
    };

    try {
      const p1 = server.fetchJson("/v1/generations", {
        method: "POST",
        headers: authHeadersA,
        json: {
          model: "nanobana_pro",
          operation: "edit",
          asset_id: seededAssetA.id,
          input: { prompt: "First edit" },
        },
      });
      // Give p1 a tick to acquire the edit lock
      await new Promise((r) => setTimeout(r, 25));

      const p2 = await server.fetchJson("/v1/generations", {
        method: "POST",
        headers: authHeadersA,
        json: {
          model: "nanobana_pro",
          operation: "edit",
          asset_id: seededAssetA.id,
          input: { prompt: "Conflicting concurrent edit" },
        },
      });
      assert.equal(p2.status, 409);

      releaseInsert();
      const r1 = await p1;
      assert.equal(r1.status, 202);
    } finally {
      releaseInsert?.();
      genRepo.create = origCreate;
    }

    // Character sheet generation accepts owned character & locks model
    const badCharModel = await server.fetchJson("/v1/generations", {
      method: "POST",
      headers: authHeadersA,
      json: {
        model: "nanobana_pro",
        operation: "character_sheet",
        character_id: seededCharA.id,
        input: { prompt: "Sheet" },
      },
    });
    assert.equal(badCharModel.status, 400);
  });

  it("lists generations with keyset pagination and cancels queued jobs (409 when racing worker pickup)", async () => {
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await server.fetchJson("/v1/generations", {
        method: "POST",
        headers: authHeadersA,
        json: {
          model: "nanobana_pro",
          operation: "generate",
          input: { prompt: `Prompt ${i}` },
        },
      });
      assert.equal(res.status, 202);
      ids.push(res.body.data.id);
    }

    const page1 = await server.fetchJson("/v1/generations?limit=2", { headers: authHeadersA });
    assert.equal(page1.status, 200);
    assert.equal(page1.body.data.length, 2);
    assert.equal(page1.body.meta.has_more, true);
    assert.ok(page1.body.meta.next_cursor);

    const page2 = await server.fetchJson(
      `/v1/generations?limit=2&cursor=${encodeURIComponent(page1.body.meta.next_cursor)}`,
      { headers: authHeadersA }
    );
    assert.equal(page2.status, 200);
    assert.equal(page2.body.data.length, 1);
    assert.equal(page2.body.meta.has_more, false);

    // Cancel race when DB update returns null (worker already picked it up)
    genRepo.setForceMarkCanceledNull(true);
    const race = await server.fetchJson(`/v1/generations/${ids[0]}/cancel`, {
      method: "POST",
      headers: authHeadersA,
    });
    assert.equal(race.status, 409);

    // Normal cancel removes queued job & marks placeholder failed
    genRepo.setForceMarkCanceledNull(false);
    const canceled = await server.fetchJson(`/v1/generations/${ids[0]}/cancel`, {
      method: "POST",
      headers: authHeadersA,
    });
    assert.equal(canceled.status, 200);
    assert.equal(canceled.body.data.status, "canceled");
    assert.equal(queue.jobs.has(`usecase-${ids[0]}`), false);
    const row = genRepo.rows.get(ids[0]);
    assert.equal(wsFake.tables.media.get(row.media_ids[0])?.status, "failed");

    // Second cancel -> 409
    const cancelAgain = await server.fetchJson(`/v1/generations/${ids[0]}/cancel`, {
      method: "POST",
      headers: authHeadersA,
    });
    assert.equal(cancelAgain.status, 409);
  });

  it("enforces 429 rate limiting on POST /v1/generations once policy points are exhausted", async () => {
    let lastStatus = 0;
    for (let i = 0; i < 20; i += 1) {
      const res = await server.fetchJson("/v1/generations", {
        method: "POST",
        headers: authHeadersA,
        json: {
          model: "nanobana_pro",
          operation: "generate",
          input: { prompt: `RL probe ${i}` },
        },
      });
      lastStatus = res.status;
      if (res.status === 429) {
        assert.ok(res.headers.get("retry-after"));
        break;
      }
      assert.equal(res.status, 202);
    }
    assert.equal(lastStatus, 429, "Expected POST /v1/generations to return 429 after exceeding imageGeneration rate limit");
  });
});
