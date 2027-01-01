/**
 * In-memory boundary fakes for System 7 (`flow-engine`) public-seam tests (ADR-0020 / Rule R20).
 *
 * HONESTY NOTICE (ADR-0020):
 * These fakes intentionally do NOT prove:
 *   - Live Postgres SQL syntax, RLS policies, FK cascades, or concurrent UNIQUE index locking
 *   - Live Redis `maxmemory-policy noeviction`, persistence, or TCP/TLS transport behavior
 *   - Live BullMQ broker lock renewal, stalled-job detection timers, or Redis Lua scripts
 *   - Live Google GenAI / Gemini HTTP API responses or upstream token quotas
 * Those production infrastructure guarantees belong to opt-in integration suites (`npm run test:integration`).
 *
 * Zero imports from `src/systems/<system>/internal/**` or `src/container.js`.
 */
import { createFlowEngineSystem } from "#flow-engine/tools";
import { encodeCursor } from "#shared";

const clone = (val) => (val === undefined ? undefined : structuredClone(val));

export function createFakeClock(initialMs = Date.parse("2026-12-24T12:00:00.000Z")) {
  let currentMs = initialMs;
  return {
    now() {
      return currentMs;
    },
    advanceBy(ms) {
      currentMs += ms;
      return currentMs;
    },
    set(ms) {
      currentMs = ms;
      return currentMs;
    },
  };
}

export function createInMemoryFlowQueue() {
  const pending = [];
  const history = [];
  const activeRunIds = new Set();
  let consumer = null;
  let running = false;
  let lastConcurrency = null;
  let failNextEnqueue = null;
  let failNextRemovePending = null;
  let failHasQueuedOrActiveJob = null;
  let disableRemovePending = false;
  let dropNext = false;

  return {
    async enqueue(job) {
      if (failNextEnqueue) {
        const err = failNextEnqueue;
        failNextEnqueue = null;
        throw err;
      }
      const envelope = clone(job);
      history.push(envelope);
      pending.push(envelope);
    },

    async removePendingJob(runId) {
      if (failNextRemovePending) {
        const err = failNextRemovePending;
        failNextRemovePending = null;
        throw err;
      }
      if (disableRemovePending) {
        return { removed: false, snapshot: null };
      }
      const idx = pending.findIndex((j) => j?.runId === runId);
      if (idx < 0) return { removed: false, snapshot: null };
      const [removedJob] = pending.splice(idx, 1);
      return {
        removed: true,
        snapshot: clone(removedJob?.snapshot ?? removedJob?.flow ?? null),
      };
    },

    async hasQueuedOrActiveJob(runId) {
      if (failHasQueuedOrActiveJob) {
        const err =
          typeof failHasQueuedOrActiveJob === "function"
            ? failHasQueuedOrActiveJob(runId)
            : failHasQueuedOrActiveJob;
        if (err) throw err;
      }
      return activeRunIds.has(runId) || pending.some((j) => j?.runId === runId);
    },

    async startConsumer(processor, { concurrency = 4 } = {}) {
      consumer = processor;
      running = true;
      lastConcurrency = concurrency;
    },

    async stopConsumer() {
      running = false;
      consumer = null;
    },

    async drain() {
      if (!running || !consumer) {
        throw new Error("InMemoryFlowQueue: cannot drain while consumer is stopped");
      }
      const maxParallel = Math.max(1, Number(lastConcurrency) || 1);
      const runBatch = async () => {
        while (pending.length > 0 && running && consumer) {
          const job = pending.shift();
          if (dropNext) {
            dropNext = false;
            continue;
          }
          if (job?.runId) activeRunIds.add(job.runId);
          try {
            await consumer(clone(job));
          } finally {
            if (job?.runId) activeRunIds.delete(job.runId);
          }
        }
      };
      const workers = Array.from({ length: Math.min(maxParallel, Math.max(1, pending.length)) }, () => runBatch());
      await Promise.all(workers);
    },

    async drainOne() {
      if (!running || !consumer) {
        throw new Error("InMemoryFlowQueue: cannot drain while consumer is stopped");
      }
      if (pending.length === 0) return false;
      const job = pending.shift();
      if (dropNext) {
        dropNext = false;
        return true;
      }
      if (job?.runId) activeRunIds.add(job.runId);
      try {
        await consumer(clone(job));
      } finally {
        if (job?.runId) activeRunIds.delete(job.runId);
      }
      return true;
    },

    pendingCount() {
      return pending.length;
    },

    getEnqueuedJobs() {
      return clone(history);
    },

    setFailNextEnqueue(err) {
      failNextEnqueue = err;
    },

    setFailNextRemovePending(err) {
      failNextRemovePending = err;
    },

    setFailHasQueuedOrActiveJob(errOrFn) {
      failHasQueuedOrActiveJob = errOrFn ?? null;
    },

    setDisableRemovePending(flag) {
      disableRemovePending = Boolean(flag);
    },

    dropNextJob() {
      dropNext = true;
    },

    isConsumerRunning() {
      return running;
    },

    getLastConcurrency() {
      return lastConcurrency;
    },
  };
}

export function createInMemoryActiveRunsStore({ clock = createFakeClock() } = {}) {
  const live = new Map();
  const idem = new Map();
  const cancels = new Map();
  let failReads = false;
  let failWrites = false;

  const isExpired = (entry) => entry.expiresAtMs != null && clock.now() >= entry.expiresAtMs;

  function pruneCancel(runId) {
    const entry = cancels.get(runId);
    if (!entry) return null;
    if (isExpired(entry)) {
      cancels.delete(runId);
      return null;
    }
    return entry;
  }

  function pruneLive(runId) {
    const entry = live.get(runId);
    if (!entry) return null;
    if (isExpired(entry)) {
      live.delete(runId);
      return null;
    }
    return entry;
  }

  function pruneIdem(key) {
    const entry = idem.get(key);
    if (!entry) return null;
    if (isExpired(entry)) {
      idem.delete(key);
      return null;
    }
    return entry;
  }

  return {
    async setLiveStatus(runId, record, ttlSeconds = 3600) {
      if (failWrites) throw new Error("Simulated Redis write failure");
      live.set(runId, {
        data: clone(record),
        expiresAtMs: ttlSeconds > 0 ? clock.now() + ttlSeconds * 1000 : null,
      });
    },

    async getLiveStatus(runId) {
      if (failReads) throw new Error("Simulated Redis read failure");
      const entry = pruneLive(runId);
      return entry ? clone(entry.data) : null;
    },

    async updateLiveStatus(runId, patch, ttlSeconds = null) {
      if (failWrites) throw new Error("Simulated Redis write failure");
      const entry = pruneLive(runId);
      if (!entry) return;
      entry.data = { ...entry.data, ...clone(patch) };
      if (Number.isInteger(ttlSeconds) && ttlSeconds > 0) {
        entry.expiresAtMs = clock.now() + ttlSeconds * 1000;
      }
    },

    async deleteLiveStatus(runId) {
      if (failWrites) throw new Error("Simulated Redis delete failure");
      live.delete(runId);
    },

    async getIdempotency(userId, key) {
      if (failReads) throw new Error("Simulated Redis idempotency read failure");
      const existing = pruneIdem(`${userId}:${key}`);
      return existing ? existing.runId : null;
    },

    async setIdempotency(userId, key, runId, ttlSeconds = 86400) {
      if (failWrites) throw new Error("Simulated Redis idempotency write failure");
      idem.set(`${userId}:${key}`, {
        runId,
        expiresAtMs: ttlSeconds > 0 ? clock.now() + ttlSeconds * 1000 : null,
      });
    },

    async claimIdempotency(userId, key, runId, ttlSeconds = 86400) {
      if (failWrites) throw new Error("Simulated Redis idempotency failure");
      const composite = `${userId}:${key}`;
      const existing = pruneIdem(composite);
      if (existing) {
        return { claimed: false, existingRunId: existing.runId };
      }
      idem.set(composite, {
        runId,
        expiresAtMs: ttlSeconds > 0 ? clock.now() + ttlSeconds * 1000 : null,
      });
      return { claimed: true, existingRunId: null };
    },

    async releaseIdempotency(userId, key, expectedRunId = null) {
      if (failWrites) throw new Error("Simulated Redis idempotency release failure");
      const composite = `${userId}:${key}`;
      if (typeof expectedRunId === "string" && expectedRunId.length > 0) {
        const existing = pruneIdem(composite);
        if (!existing || existing.runId !== expectedRunId) return;
      }
      idem.delete(composite);
    },

    async requestCancel(runId, ttlSeconds = 86_400) {
      if (failWrites) throw new Error("Simulated Redis cancel write failure");
      cancels.set(runId, {
        expiresAtMs: ttlSeconds > 0 ? clock.now() + ttlSeconds * 1000 : null,
      });
    },

    async isCancelRequested(runId) {
      if (failReads) throw new Error("Simulated Redis cancel read failure");
      return Boolean(pruneCancel(runId));
    },

    async getCancelledRunIds(runIds = []) {
      if (failReads) throw new Error("Simulated Redis cancel read failure");
      if (!Array.isArray(runIds) || runIds.length === 0) return [];
      return runIds.filter((id) => Boolean(pruneCancel(id)));
    },

    async clearCancel(runId) {
      if (failWrites) throw new Error("Simulated Redis cancel delete failure");
      cancels.delete(runId);
    },

    getCancelTtlMs(runId) {
      const entry = pruneCancel(runId);
      if (!entry || entry.expiresAtMs == null) return null;
      return Math.max(0, entry.expiresAtMs - clock.now());
    },

    hasLiveStatus(runId) {
      return Boolean(pruneLive(runId));
    },

    getLiveRaw(runId) {
      const entry = pruneLive(runId);
      return entry ? clone(entry.data) : null;
    },

    getLiveTtlMs(runId) {
      const entry = pruneLive(runId);
      if (!entry || entry.expiresAtMs == null) return null;
      return Math.max(0, entry.expiresAtMs - clock.now());
    },

    hasIdempotencyKey(userId, key) {
      return Boolean(pruneIdem(`${userId}:${key}`));
    },

    clearIdempotencyKey(userId, key) {
      idem.delete(`${userId}:${key}`);
    },

    clearAllIdempotencyKeys() {
      idem.clear();
    },

    dump() {
      const out = {};
      for (const [k] of live) {
        const entry = pruneLive(k);
        if (entry) out[k] = clone(entry.data);
      }
      return out;
    },

    setFailReads(flag) {
      failReads = Boolean(flag);
    },

    setFailWrites(flag) {
      failWrites = Boolean(flag);
    },
  };
}

export function createInMemoryFlowRunRepository({ clock = createFakeClock() } = {}) {
  const rows = new Map();
  let failNextWrite = null;
  let failAllWrites = false;
  let failReads = false;
  let readCount = 0;
  const opCounts = {
    insertRun: 0,
    markRunning: 0,
    finalizeRun: 0,
  };
  const opFaults = new Map();

  function checkOpFault(op) {
    if (!opFaults.has(op)) return;
    const fault = opFaults.get(op);
    if (typeof fault === "function") {
      const err = fault();
      if (err) throw err;
    } else if (fault) {
      opFaults.delete(op);
      throw fault;
    }
  }

  function checkWriteFault(op) {
    checkOpFault(op);
    if (failAllWrites) {
      throw new Error("Simulated Postgres write failure");
    }
    if (failNextWrite) {
      const err = failNextWrite;
      failNextWrite = null;
      throw err;
    }
  }

  function checkReadFault(op) {
    readCount += 1;
    checkOpFault(op);
    if (failReads) {
      throw new Error("Simulated Postgres read failure");
    }
  }

  function compareIdsDesc(aId, bId) {
    const a = String(aId).toLowerCase();
    const b = String(bId).toLowerCase();
    if (b > a) return 1;
    if (b < a) return -1;
    return 0;
  }

  return {
    async insertRun({
      id,
      userId,
      flowId = null,
      clientIdempotencyKey = null,
      status = "pending",
      startedAt = null,
      createdAt,
    }) {
      opCounts.insertRun += 1;
      checkWriteFault("insertRun");
      if (clientIdempotencyKey != null) {
        for (const existing of rows.values()) {
          if (existing.user_id === userId && existing.client_idempotency_key === clientIdempotencyKey) {
            throw Object.assign(new Error("duplicate key value violates unique constraint idx_flow_runs_client_idem"), {
              code: "23505",
              constraint: "idx_flow_runs_client_idem",
            });
          }
        }
      }
      const ts = createdAt || new Date(clock.now()).toISOString();
      const row = {
        id,
        user_id: userId,
        flow_id: flowId,
        client_idempotency_key: clientIdempotencyKey,
        status,
        total_cost_credits: 0,
        final_output: null,
        node_summaries: {},
        error_summary: null,
        started_at: startedAt,
        finished_at: null,
        created_at: ts,
        updated_at: ts,
      };
      rows.set(id, row);
      return clone(row);
    },

    async markRunning({ runId, userId, flowId = null, startedAt, clientIdempotencyKey = null }) {
      opCounts.markRunning += 1;
      checkWriteFault("markRunning");
      const ts = startedAt || new Date(clock.now()).toISOString();
      const existing = rows.get(runId);
      if (existing) {
        existing.status = "running";
        existing.started_at = existing.started_at || ts;
        existing.updated_at = ts;
        return clone(existing);
      }
      const row = {
        id: runId,
        user_id: userId,
        flow_id: flowId,
        client_idempotency_key: clientIdempotencyKey,
        status: "running",
        total_cost_credits: 0,
        final_output: null,
        node_summaries: {},
        error_summary: null,
        started_at: ts,
        finished_at: null,
        created_at: ts,
        updated_at: ts,
      };
      rows.set(runId, row);
      return clone(row);
    },

    async finalizeRun({
      runId,
      status,
      finalOutput = null,
      nodeSummaries = undefined,
      totalCostCredits = 0,
      errorSummary = null,
      finishedAt,
      clearIdempotencyKey = false,
    }) {
      opCounts.finalizeRun += 1;
      checkWriteFault("finalizeRun");
      const existing = rows.get(runId);
      if (!existing || (existing.status !== "pending" && existing.status !== "running")) return null;
      const ts = finishedAt || new Date(clock.now()).toISOString();
      existing.status = status;
      existing.final_output = clone(finalOutput);
      if (nodeSummaries !== undefined) {
        existing.node_summaries = clone(nodeSummaries);
      }
      existing.total_cost_credits = Number(totalCostCredits || 0);
      existing.error_summary = clone(errorSummary);
      existing.finished_at = ts;
      existing.updated_at = ts;
      if (clearIdempotencyKey === true) {
        existing.client_idempotency_key = null;
      }
      return clone(existing);
    },

    async findById({ userId, runId }) {
      checkReadFault("findById");
      const row = rows.get(runId);
      if (!row || row.user_id !== userId) return null;
      return clone(row);
    },

    async findByIdempotencyKey({ userId, clientIdempotencyKey }) {
      checkReadFault("findByIdempotencyKey");
      if (clientIdempotencyKey == null) return null;
      for (const row of rows.values()) {
        if (row.user_id === userId && row.client_idempotency_key === clientIdempotencyKey) {
          return clone(row);
        }
      }
      return null;
    },

    async listByUser({ userId, cursor = null, limit = 20 }) {
      checkReadFault("listByUser");
      const owned = [...rows.values()]
        .filter((r) => r.user_id === userId)
        .filter((r) => {
          if (!cursor) return true;
          const rt = Date.parse(r.created_at);
          const ct = Date.parse(cursor.t);
          if (rt < ct) return true;
          if (rt > ct) return false;
          return String(r.id).toLowerCase() < String(cursor.id).toLowerCase();
        })
        .sort((a, b) => {
          const diff = Date.parse(b.created_at) - Date.parse(a.created_at);
          return diff !== 0 ? diff : compareIdsDesc(a.id, b.id);
        });

      const hasMore = owned.length > limit;
      const page = hasMore ? owned.slice(0, limit) : owned;
      const last = page[page.length - 1];
      const nextCursor = hasMore && last ? encodeCursor({ v: 1, t: last.created_at, id: last.id }) : null;
      return { items: clone(page), nextCursor, hasMore };
    },

    async deleteTerminalOlderThan({ olderThan }) {
      checkWriteFault("deleteTerminalOlderThan");
      const cutoff = Date.parse(olderThan);
      let deletedCount = 0;
      for (const [id, row] of rows.entries()) {
        if ((row.status === "completed" || row.status === "failed") && Date.parse(row.created_at) < cutoff) {
          rows.delete(id);
          deletedCount += 1;
        }
      }
      return { deletedCount };
    },

    async findStuckRunningRunIds({ cutoffIso, limit = 100 }) {
      checkReadFault("findStuckRunningRunIds");
      const cutoff = Date.parse(cutoffIso);
      return [...rows.values()]
        .filter((row) => row.status === "running" && row.started_at && Date.parse(row.started_at) < cutoff)
        .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))
        .slice(0, limit)
        .map((row) => row.id);
    },

    async markStuckRunById({ runId, cutoffIso, finishedAt, errorSummary }) {
      checkWriteFault("markStuckRunById");
      const cutoff = Date.parse(cutoffIso);
      const row = rows.get(runId);
      if (!row || row.status !== "running" || !row.started_at || !(Date.parse(row.started_at) < cutoff)) {
        return false;
      }
      row.status = "failed";
      row.finished_at = finishedAt;
      row.error_summary = clone(errorSummary);
      row.updated_at = finishedAt;
      return true;
    },

    async findStuckPendingRuns({ cutoffIso, limit = 100 }) {
      checkReadFault("findStuckPendingRuns");
      const cutoff = Date.parse(cutoffIso);
      return [...rows.values()]
        .filter((row) => row.status === "pending" && row.created_at && Date.parse(row.created_at) < cutoff)
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
        .slice(0, limit)
        .map((row) => ({
          id: row.id,
          user_id: row.user_id,
          client_idempotency_key: row.client_idempotency_key,
        }));
    },

    async markStuckPendingById({ runId, cutoffIso, finishedAt, errorSummary }) {
      checkWriteFault("markStuckPendingById");
      const cutoff = Date.parse(cutoffIso);
      const row = rows.get(runId);
      if (!row || row.status !== "pending" || !row.created_at || !(Date.parse(row.created_at) < cutoff)) {
        return false;
      }
      row.status = "failed";
      row.finished_at = finishedAt;
      row.error_summary = clone(errorSummary);
      row.client_idempotency_key = null;
      row.updated_at = finishedAt;
      return true;
    },

    async markStuckRunningAsFailed({ cutoffIso, finishedAt, errorSummary }) {
      checkWriteFault("markStuckRunningAsFailed");
      const cutoff = Date.parse(cutoffIso);
      const runIds = [];
      for (const row of rows.values()) {
        if (row.status === "running" && row.started_at && Date.parse(row.started_at) < cutoff) {
          row.status = "failed";
          row.finished_at = finishedAt;
          row.error_summary = clone(errorSummary);
          row.updated_at = finishedAt;
          runIds.push(row.id);
        }
      }
      return { runIds };
    },

    seedRow(row) {
      const ts = row.created_at || new Date(clock.now()).toISOString();
      const normalized = {
        id: row.id,
        user_id: row.user_id,
        flow_id: row.flow_id ?? null,
        client_idempotency_key: row.client_idempotency_key ?? null,
        status: row.status ?? "pending",
        total_cost_credits: Number(row.total_cost_credits ?? 0),
        final_output: clone(row.final_output ?? null),
        node_summaries: clone(row.node_summaries ?? {}),
        error_summary: clone(row.error_summary ?? null),
        started_at: row.started_at ?? null,
        finished_at: row.finished_at ?? null,
        created_at: ts,
        updated_at: row.updated_at ?? ts,
      };
      rows.set(normalized.id, normalized);
      return clone(normalized);
    },

    getRawRow(runId) {
      return clone(rows.get(runId) ?? null);
    },

    getAllRows() {
      return clone([...rows.values()]);
    },

    getReadCount() {
      return readCount;
    },

    resetReadCount() {
      readCount = 0;
    },

    getOpCounts() {
      return { ...opCounts };
    },

    resetOpCounts() {
      opCounts.insertRun = 0;
      opCounts.markRunning = 0;
      opCounts.finalizeRun = 0;
    },

    setFailNextWrite(err) {
      failNextWrite = err;
    },

    setFailAllWrites(flag) {
      failAllWrites = Boolean(flag);
    },

    setFailReads(flag) {
      failReads = Boolean(flag);
    },

    setFailOnOperation(op, errOrFn) {
      if (errOrFn == null) {
        opFaults.delete(op);
      } else {
        opFaults.set(op, errOrFn);
      }
    },
  };
}

export function createFakeModelsPort(handler = null) {
  const calls = [];
  return {
    calls,
    async runModel(params) {
      calls.push(clone(params));
      if (typeof handler === "function") {
        return handler(params);
      }
      return {
        content: `echo:${params?.prompt ?? ""}`,
        raw: `echo:${params?.prompt ?? ""}`,
        model: params?.modelId || "gemini-3.1-flash-lite",
        durationMs: 1,
      };
    },
  };
}

export function createFakeWorkspacePort(handler = null) {
  const calls = [];
  const getterCalls = {
    assertWorkspaceOwns: [],
    getCharacterPromptContext: [],
    getElementPromptContext: [],
    getMediaById: [],
    getAssetPrimaryMedia: [],
  };
  let seq = 0;
  const saveHandler = typeof handler === "function" ? handler : handler?.saveMedia;
  const overrides = typeof handler === "object" && handler ? handler : {};

  return {
    calls,
    getterCalls,
    async saveMedia(params) {
      calls.push(clone(params));
      if (typeof saveHandler === "function") {
        return saveHandler(params);
      }
      seq += 1;
      const isUpdate = Boolean(params?.mediaId);
      const mediaId = isUpdate ? params.mediaId : `saved-media-${seq}`;
      const assetId = isUpdate ? null : `saved-asset-${seq}`;
      return {
        mediaId,
        assetId,
        url: `https://storage.test/object/public/generated_images/${params.userId}/uploads/${mediaId}.png`,
        status: "completed",
      };
    },
    async assertWorkspaceOwns(type, id, userId) {
      getterCalls.assertWorkspaceOwns.push({ type, id, userId });
      if (typeof overrides.assertWorkspaceOwns === "function") {
        return overrides.assertWorkspaceOwns(type, id, userId);
      }
      return { id, user_id: userId };
    },
    async getCharacterPromptContext(params) {
      getterCalls.getCharacterPromptContext.push(clone(params));
      if (typeof overrides.getCharacterPromptContext === "function") {
        return overrides.getCharacterPromptContext(params);
      }
      const id = params?.characterId;
      return {
        id,
        name: `Char ${id}`,
        description: "",
        traits: [],
        referenceMediaUrls: [`https://storage.test/object/public/generated_images/chars/${id}.png`],
      };
    },
    async getElementPromptContext(params) {
      getterCalls.getElementPromptContext.push(clone(params));
      if (typeof overrides.getElementPromptContext === "function") {
        return overrides.getElementPromptContext(params);
      }
      const ids = params?.elementIds || [];
      return {
        elements: ids.map((id) => ({
          id,
          name: `Elem ${id}`,
          description: "",
          guidelines: "",
          referenceMediaUrls: [`https://storage.test/object/public/generated_images/elems/${id}.png`],
        })),
        referenceMediaUrls: ids.map((id) => `https://storage.test/object/public/generated_images/elems/${id}.png`),
      };
    },
    async getMediaById(id) {
      getterCalls.getMediaById.push(id);
      if (typeof overrides.getMediaById === "function") {
        return overrides.getMediaById(id);
      }
      return {
        id,
        url: `https://storage.test/object/public/generated_images/media/${id}.png`,
        status: "success",
        mediaType: "image",
      };
    },
    async getAssetPrimaryMedia(id) {
      getterCalls.getAssetPrimaryMedia.push(id);
      if (typeof overrides.getAssetPrimaryMedia === "function") {
        return overrides.getAssetPrimaryMedia(id);
      }
      return {
        id: `primary-${id}`,
        mediaId: `primary-${id}`,
        url: `https://storage.test/object/public/generated_images/assets/${id}.png`,
        status: "success",
        mediaType: "image",
      };
    },
  };
}

export function createInMemoryFlowLoader(initialEntries = {}) {
  const store = new Map();
  for (const [flowId, entry] of Object.entries(initialEntries || {})) {
    store.set(flowId, clone(entry));
  }

  const calls = [];
  const counts = new Map();
  let fault = null;

  async function flowLoader({ flowId, userId = null } = {}) {
    calls.push({ flowId, userId });
    counts.set(flowId, (counts.get(flowId) || 0) + 1);

    if (typeof fault === "function") {
      const maybeErr = await fault({ flowId, userId });
      if (maybeErr) throw maybeErr;
    } else if (fault) {
      throw fault;
    }

    if (!store.has(flowId)) {
      return null;
    }
    return clone(store.get(flowId));
  }

  flowLoader.calls = calls;
  flowLoader.set = (flowId, entry) => {
    store.set(flowId, clone(entry));
  };
  flowLoader.delete = (flowId) => {
    store.delete(flowId);
  };
  flowLoader.clear = () => {
    store.clear();
  };
  flowLoader.setFailure = (errOrFn) => {
    fault = errOrFn ?? null;
  };
  flowLoader.getCallCount = (flowId) => counts.get(flowId) || 0;
  flowLoader.getTotalCalls = () => calls.length;
  flowLoader.resetCalls = () => {
    calls.length = 0;
    counts.clear();
  };

  return flowLoader;
}

export function createInMemoryFlowStoreRepository({ clock = createFakeClock() } = {}) {
  const rows = new Map();
  let getCalls = 0;

  return {
    rows,
    getReadCount() {
      return getCalls;
    },
    resetReadCount() {
      getCalls = 0;
    },
    async insertFlow({
      id,
      userId = null,
      trust = "user",
      name,
      description = null,
      definition,
      createdAt = null,
      updatedAt = null,
    }) {
      const nowIso = new Date(clock.now()).toISOString();
      const row = {
        id,
        user_id: trust === "platform" ? null : userId,
        trust,
        name,
        description,
        definition: clone(definition),
        created_at: createdAt ?? nowIso,
        updated_at: updatedAt ?? nowIso,
      };
      rows.set(id, row);
      return clone(row);
    },
    async getFlowById(flowId) {
      getCalls += 1;
      const row = rows.get(flowId);
      return row ? clone(row) : null;
    },
    async updateFlow({ flowId, userId = null, trust = "user", patch }) {
      const existing = rows.get(flowId);
      if (!existing) return null;
      if (existing.trust !== trust) return null;
      if (trust === "platform") {
        if (existing.user_id !== null) return null;
      } else if (existing.user_id !== userId) {
        return null;
      }
      const next = {
        ...existing,
        ...clone(patch),
      };
      rows.set(flowId, next);
      return clone(next);
    },
    async listFlows({ userId = null, trust = "user", limit = 20, cursor = null }) {
      const matched = [];
      for (const row of rows.values()) {
        if (row.trust !== trust) continue;
        if (trust === "platform") {
          if (row.user_id !== null) continue;
        } else if (row.user_id !== userId) {
          continue;
        }
        matched.push(row);
      }
      matched.sort((a, b) => {
        if (a.updated_at !== b.updated_at) {
          return a.updated_at < b.updated_at ? 1 : -1;
        }
        return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
      const filtered = cursor
        ? matched.filter(
            (r) =>
              r.updated_at < cursor.t || (r.updated_at === cursor.t && r.id < cursor.id)
          )
        : matched;
      const hasMore = filtered.length > limit;
      const page = hasMore ? filtered.slice(0, limit) : filtered;
      const last = page.length > 0 ? page[page.length - 1] : null;
      const nextCursor =
        hasMore && last
          ? encodeCursor({ v: 1, t: last.updated_at, id: last.id })
          : null;
      return {
        items: page.map((r) => ({
          id: r.id,
          user_id: r.user_id,
          trust: r.trust,
          name: r.name,
          description: r.description,
          created_at: r.created_at,
          updated_at: r.updated_at,
        })),
        nextCursor,
      };
    },
    async deleteFlow({ flowId, userId = null, trust = "user" }) {
      const existing = rows.get(flowId);
      if (!existing) return false;
      if (existing.trust !== trust) return false;
      if (trust === "platform") {
        if (existing.user_id !== null) return false;
      } else if (existing.user_id !== userId) {
        return false;
      }
      rows.delete(flowId);
      return true;
    },
  };
}

export function createTestFlowEngine(overrides = {}) {
  const clock = overrides.clock ?? createFakeClock();
  const queue = overrides.queue ?? createInMemoryFlowQueue();
  const activeRuns = overrides.activeRuns ?? createInMemoryActiveRunsStore({ clock });
  const history = overrides.history ?? createInMemoryFlowRunRepository({ clock });
  const flowStore =
    "flowStore" in overrides ? overrides.flowStore : createInMemoryFlowStoreRepository({ clock });
  const models = overrides.models ?? createFakeModelsPort();
  const workspace = "workspace" in overrides ? overrides.workspace : createFakeWorkspacePort();

  const engine = createFlowEngineSystem({
    clock,
    queue,
    activeRuns,
    history,
    flowStore,
    models,
    workspace,
    finishRetryDelaysMs: overrides.finishRetryDelaysMs ?? [0, 0],
    ...overrides,
  });

  return { engine, clock, queue, activeRuns, history, flowStore, models, workspace };
}
