import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GenerationRepository } from "#generation/tools";
import { decodeCursor } from "#shared";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const PROJ_1 = "33333333-3333-4333-8333-333333333333";
const PROJ_2 = "44444444-4444-4444-8444-444444444444";
const ASSET_1 = "55555555-5555-4555-8555-555555555555";

/**
 * Minimal faithful PostgREST query builder that actually evaluates eq, in,
 * and keyset `.or("created_at.lt.<t>,and(created_at.eq.<t>,id.lt.<id>)")`,
 * order, limit, insert (with 23505 unique constraint on (user_id, idempotency_key)),
 * and conditional update.
 */
function createFaithfulGenerationClient(initialRows = []) {
  const rows = initialRows.map((r) => ({ ...r }));

  function parseOrFilter(expr) {
    const m = String(expr).match(
      /^created_at\.lt\.([^,]+),and\(created_at\.eq\.([^,]+),id\.lt\.([^)]+)\)$/
    );
    if (!m) {
      throw new Error(`Unsupported .or() filter in fake client: ${expr}`);
    }
    const [, ltT, eqT, ltId] = m;
    const ltMs = Date.parse(ltT);
    const eqMs = Date.parse(eqT);
    return (row) => {
      const rowMs = Date.parse(row.created_at);
      return rowMs < ltMs || (rowMs === eqMs && String(row.id) < String(ltId));
    };
  }

  function makeQuery(table) {
    const state = {
      op: "select",
      payload: null,
      filters: [],
      orders: [],
      limitCount: null,
      singleMode: null,
    };

    const builder = {
      select() {
        return builder;
      },
      insert(payload) {
        state.op = "insert";
        state.payload = payload;
        return builder;
      },
      update(payload) {
        state.op = "update";
        state.payload = payload;
        return builder;
      },
      eq(col, val) {
        state.filters.push((r) => r[col] === val);
        return builder;
      },
      in(col, vals) {
        const set = new Set(vals);
        state.filters.push((r) => set.has(r[col]));
        return builder;
      },
      or(expr) {
        state.filters.push(parseOrFilter(expr));
        return builder;
      },
      order(col, { ascending = true } = {}) {
        state.orders.push({ col, ascending });
        return builder;
      },
      limit(n) {
        state.limitCount = n;
        return builder;
      },
      single() {
        state.singleMode = "single";
        return builder;
      },
      maybeSingle() {
        state.singleMode = "maybeSingle";
        return builder;
      },
      then(resolve, reject) {
        try {
          if (table !== "generations") {
            return resolve({ data: null, error: new Error(`Unexpected table: ${table}`) });
          }

          if (state.op === "insert") {
            const p = state.payload;
            if (
              p.idempotency_key &&
              rows.some(
                (r) => r.user_id === p.user_id && r.idempotency_key === p.idempotency_key
              )
            ) {
              return resolve({
                data: null,
                error: {
                  code: "23505",
                  message:
                    'duplicate key value violates unique constraint "idx_generations_user_idem"',
                  details: `Key (user_id, idempotency_key)=(${p.user_id}, ${p.idempotency_key}) already exists.`,
                },
              });
            }
            const inserted = {
              id: p.id || randomUUID(),
              created_at: p.created_at || new Date().toISOString(),
              started_at: null,
              completed_at: null,
              error_code: null,
              error_message: null,
              ...p,
            };
            rows.push(inserted);
            return resolve({ data: { ...inserted }, error: null });
          }

          if (state.op === "update") {
            const matched = rows.filter((r) => state.filters.every((fn) => fn(r)));
            for (const r of matched) {
              Object.assign(r, state.payload);
            }
            const out = matched.map((r) => ({ ...r }));
            if (state.singleMode === "maybeSingle") {
              return resolve({ data: out[0] || null, error: null });
            }
            return resolve({ data: out, error: null });
          }

          let out = rows.filter((r) => state.filters.every((fn) => fn(r))).map((r) => ({ ...r }));
          for (let i = state.orders.length - 1; i >= 0; i -= 1) {
            const { col, ascending } = state.orders[i];
            out.sort((a, b) => {
              const av = col === "created_at" ? Date.parse(a[col]) : String(a[col] || "");
              const bv = col === "created_at" ? Date.parse(b[col]) : String(b[col] || "");
              if (av === bv) return 0;
              return ascending ? (av < bv ? -1 : 1) : av > bv ? -1 : 1;
            });
          }
          if (state.limitCount !== null) {
            out = out.slice(0, state.limitCount);
          }
          if (state.singleMode === "maybeSingle") {
            return resolve({ data: out[0] || null, error: null });
          }
          if (state.singleMode === "single") {
            return resolve({
              data: out[0] || null,
              error: out[0] ? null : { code: "PGRST116", message: "No rows" },
            });
          }
          return resolve({ data: out, error: null });
        } catch (err) {
          return reject ? reject(err) : resolve({ data: null, error: err });
        }
      },
    };
    return builder;
  }

  return {
    rows,
    from: (table) => makeQuery(table),
  };
}

describe("System 1: GenerationRepository — keyset pagination, transitions & 23505 translation", () => {
  it("normalizes inserted rows and translates Postgres 23505 unique idempotency conflicts", async () => {
    const client = createFaithfulGenerationClient();
    const repo = new GenerationRepository(client);

    const created = await repo.create({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      user_id: USER_A,
      project_id: PROJ_1,
      model: "nanobana_pro",
      modality: "image",
      operation: "generate",
      status: "queued",
      idempotency_key: "idem-key-1",
    });

    assert.deepEqual(created.media_ids, []);
    assert.deepEqual(created.input, {});
    assert.deepEqual(created.metadata, {});
    assert.deepEqual(created.webhook_events, ["generation.completed", "generation.failed"]);

    await assert.rejects(
      () =>
        repo.create({
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
          user_id: USER_A,
          project_id: PROJ_1,
          model: "nanobana_pro",
          modality: "image",
          operation: "generate",
          status: "queued",
          idempotency_key: "idem-key-1",
        }),
      (err) => err.code === "23505" && err.constraint === "idx_generations_user_idem"
    );

    const found = await repo.findByIdempotencyKey(USER_A, "idem-key-1");
    assert.equal(found?.id, created.id);
    assert.equal(await repo.findByIdempotencyKey(USER_B, "idem-key-1"), null);
    assert.equal(await repo.findOwnedById(created.id, USER_B), null);
  });

  it("evaluates real keyset cursor ordering across tied timestamps without duplicates or gaps", async () => {
    const tNew = "2026-12-10T10:00:05.000Z";
    const tTie = "2026-12-10T10:00:03.000Z";
    const tOld = "2026-12-10T10:00:01.000Z";

    const seed = [
      { id: "00000000-0000-4000-8000-000000000005", user_id: USER_A, project_id: PROJ_1, asset_id: ASSET_1, status: "queued", modality: "image", model: "nanobana_pro", created_at: tNew },
      { id: "00000000-0000-4000-8000-000000000004", user_id: USER_A, project_id: PROJ_1, asset_id: null, status: "succeeded", modality: "image", model: "nanobana_pro", created_at: tTie },
      { id: "00000000-0000-4000-8000-000000000003", user_id: USER_A, project_id: PROJ_1, asset_id: null, status: "succeeded", modality: "image", model: "nanobana_pro", created_at: tTie },
      { id: "00000000-0000-4000-8000-000000000002", user_id: USER_A, project_id: PROJ_1, asset_id: null, status: "failed", modality: "video", model: "veo_3_1", created_at: tTie },
      { id: "00000000-0000-4000-8000-000000000001", user_id: USER_A, project_id: PROJ_2, asset_id: null, status: "queued", modality: "image", model: "nanobana_pro", created_at: tOld },
      { id: "00000000-0000-4000-8000-000000000099", user_id: USER_B, project_id: PROJ_1, asset_id: null, status: "queued", modality: "image", model: "nanobana_pro", created_at: tNew },
    ];

    const repo = new GenerationRepository(createFaithfulGenerationClient(seed));

    const p1 = await repo.listPaginated({ userId: USER_A, limit: 2 });
    assert.equal(p1.hasMore, true);
    assert.deepEqual(
      p1.items.map((r) => r.id),
      ["00000000-0000-4000-8000-000000000005", "00000000-0000-4000-8000-000000000004"]
    );

    const p2 = await repo.listPaginated({
      userId: USER_A,
      limit: 2,
      decodedCursor: decodeCursor(p1.nextCursor),
    });
    assert.equal(p2.hasMore, true);
    assert.deepEqual(
      p2.items.map((r) => r.id),
      ["00000000-0000-4000-8000-000000000003", "00000000-0000-4000-8000-000000000002"]
    );

    const p3 = await repo.listPaginated({
      userId: USER_A,
      limit: 2,
      decodedCursor: decodeCursor(p2.nextCursor),
    });
    assert.equal(p3.hasMore, false);
    assert.equal(p3.nextCursor, null);
    assert.deepEqual(
      p3.items.map((r) => r.id),
      ["00000000-0000-4000-8000-000000000001"]
    );

    // Combined filters isolate rows accurately
    const filtered = await repo.listPaginated({
      userId: USER_A,
      projectId: PROJ_1,
      status: "succeeded",
      modality: "image",
      model: "nanobana_pro",
      limit: 10,
    });
    assert.deepEqual(
      filtered.items.map((r) => r.id),
      ["00000000-0000-4000-8000-000000000004", "00000000-0000-4000-8000-000000000003"]
    );

    const byAsset = await repo.listPaginated({ userId: USER_A, assetId: ASSET_1, limit: 10 });
    assert.deepEqual(byAsset.items.map((r) => r.id), ["00000000-0000-4000-8000-000000000005"]);
  });

  it("rejects malformed pagination cursors with 400 invalid_cursor", async () => {
    const repo = new GenerationRepository(createFaithfulGenerationClient());
    await assert.rejects(
      () =>
        repo.listPaginated({
          userId: USER_A,
          decodedCursor: { v: 1, t: "not-a-timestamp", id: "not-a-uuid" },
        }),
      (err) => err.statusCode === 400 && err.code === "invalid_cursor"
    );
  });

  it("enforces conditional lifecycle transitions so canceled/succeeded rows are never resurrected", async () => {
    const client = createFaithfulGenerationClient();
    const repo = new GenerationRepository(client);

    const g1 = await repo.create({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
      user_id: USER_A,
      project_id: PROJ_1,
      model: "nanobana_pro",
      modality: "image",
      operation: "generate",
      status: "queued",
    });

    assert.equal((await repo.markProcessing(g1.id))?.status, "processing");
    assert.equal(await repo.markProcessing(g1.id), null);
    assert.equal(await repo.markCanceled(g1.id), null);
    assert.equal((await repo.markSucceeded(g1.id))?.status, "succeeded");
    assert.equal(await repo.markFailed(g1.id, { errorCode: "late", errorMessage: "late" }), null);

    const g2 = await repo.create({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
      user_id: USER_A,
      project_id: PROJ_1,
      model: "nanobana_pro",
      modality: "image",
      operation: "generate",
      status: "queued",
    });
    assert.equal((await repo.markCanceled(g2.id))?.status, "canceled");
    assert.equal(await repo.markProcessing(g2.id), null);
    assert.equal(await repo.markSucceeded(g2.id), null);
  });
});
