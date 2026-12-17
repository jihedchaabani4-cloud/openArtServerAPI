import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
    MediaRepository,
    AssetRepository,
    AssetMediaRepository,
    AssetMediaService,
    CharacterMediaService,
    CharacterMediaRepository,
    ElementMediaService,
    ElementService,
    ElementMediaRepository,
} from "#media/tools";
import { inferAssetMediaRole, ASSET_MEDIA_ROLES } from "../../../src/systems/media/internal/assets/db/assetMediaRole.js";
import { supabase } from "#shared/db/supabase.js";
import { GenerationService } from "#generation/tools";
import { ProjectReadService } from "#workspace/tools";
import { db, createOwnershipResolvers } from "../../../src/container.js";
import { CrudServiceError } from "#shared";
import { assertOwns, configureOwnershipResolvers } from "#identity/tools";
const setDb = (targetDb) => configureOwnershipResolvers(createOwnershipResolvers(targetDb));

// ─── Source: workflowMediaCompatibilityReads.test.js ───
{
function makeQuery(result, onCall = () => {}) {
  const query = {
    select(cols) { onCall("select", cols); return query; },
    eq(col, val) { onCall("eq", col, val); return query; },
    in(col, vals) { onCall("in", col, vals); return query; },
    or(expr) { onCall("or", expr); return query; },
    not(col, op, val) { onCall("not", col, op, val); return query; },
    order(col, opts) { onCall("order", col, opts); return query; },
    limit(n) { onCall("limit", n); return query; },
    single() { return Promise.resolve(result); },
    maybeSingle() { return Promise.resolve(result); },
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  };
  return query;
}

describe("B3: asset_media junction readers, tenant isolation & candidate library payload", () => {
  it("AssetMediaRepository.findByAsset queries asset_media exclusively and preserves response fields", async () => {
    const repo = new AssetMediaRepository();
    repo.client = () => ({
      from(table) {
        if (table === "asset_media") {
          return makeQuery({
            data: [
              {
                asset_id: "wf-1",
                media_id: "media-1",
                version_number: 1,
                parent_media_id: null,
                role: "output",
                is_primary: true,
                created_at: "2026-01-01T00:00:00Z",
                media: {
                  id: "media-1",
                  step_id: "image_generation",
                  url: "https://example.com/out.png",
                },
              },
            ],
            error: null,
          });
        }
        throw new Error(`unexpected table ${table}`);
      },
    });

    const rows = await repo.findByAsset("wf-1");

    assert.equal(rows.length, 1);
    assert.deepEqual(
      {
        id: rows[0].id,
        asset_id: rows[0].asset_id,
        assetId: rows[0].assetId,
        workflow_id: rows[0].workflow_id,
        workflowId: rows[0].workflowId,
        version_number: rows[0].version_number,
        versionNumber: rows[0].versionNumber,
        parent_media_id: rows[0].parent_media_id,
        parentMediaId: rows[0].parentMediaId,
        step_id: rows[0].step_id,
        url: rows[0].url,
        role: rows[0].role,
        mediaRole: rows[0].mediaRole,
        is_primary: rows[0].is_primary,
        isPrimary: rows[0].isPrimary,
        workflow_media_created_at: rows[0].workflow_media_created_at,
      },
      {
        id: "media-1",
        asset_id: "wf-1",
        assetId: "wf-1",
        workflow_id: "wf-1",
        workflowId: "wf-1",
        version_number: 1,
        versionNumber: 1,
        parent_media_id: null,
        parentMediaId: null,
        step_id: "image_generation",
        url: "https://example.com/out.png",
        role: "output",
        mediaRole: "output",
        is_primary: true,
        isPrimary: true,
        workflow_media_created_at: "2026-01-01T00:00:00Z",
      }
    );
  });

  it("AssetMediaRepository.findByAsset returns empty array when asset_media has no rows and does NOT fall back to media.workflow_id", async () => {
    const calls = [];
    const repo = new AssetMediaRepository();
    repo.client = () => ({
      from(table) {
        calls.push(table);
        if (table === "asset_media") {
          return makeQuery({ data: [], error: null });
        }
        throw new Error(`unexpected fallback to table ${table}`);
      },
    });

    const rows = await repo.findByAsset("wf-empty");

    assert.deepEqual(calls, ["asset_media"]);
    assert.deepEqual(rows, []);
  });

  it("AssetRepository.getPrimaryMedia queries asset_media with is_primary = true ONLY (no media.workflow_id fallback)", async () => {
    const calls = [];
    const repo = new AssetRepository();
    repo.client = () => ({
      from(table) {
        calls.push(table);
        if (table === "asset_media") {
          return makeQuery({ data: null, error: null });
        }
        throw new Error(`unexpected fallback to table ${table}`);
      },
    });

    const media = await repo.getPrimaryMedia("wf-unpinned");

    assert.equal(media, null);
    assert.deepEqual(calls, ["asset_media"]);
  });

  it("AssetMediaRepository.findLatestByAsset and findMediaByIdOrAsset query asset_media without media.workflow_id", async () => {
    const ops = [];
    const repo = new AssetMediaRepository();
    repo.client = () => ({
      from(table) {
        if (table === "media") {
          return makeQuery(
            { data: null, error: null },
            (op, a, b) => ops.push({ table, op, a, b })
          );
        }
        if (table === "asset_media") {
          return makeQuery(
            {
              data: [
                {
                  asset_id: "wf-latest-1",
                  version_number: 2,
                  parent_media_id: "m-parent-1",
                  role: "edit",
                  created_at: "2026-01-02T00:00:00Z",
                  asset: { id: "wf-latest-1", source_type: "generation", source_asset_id: null },
                  media: {
                    id: "m-latest-1",
                    url: "https://example.com/latest.png",
                    config: null,
                  },
                },
              ],
              error: null,
            },
            (op, a, b) => ops.push({ table, op, a, b })
          );
        }
        throw new Error(`unexpected table ${table}`);
      },
    });

    const latest = await repo.findMediaByIdOrAsset("wf-latest-1");
    assert.equal(latest?.id, "m-latest-1");
    assert.equal(latest?.asset_id, "wf-latest-1");
    assert.equal(latest?.workflow_id, "wf-latest-1");
    assert.equal(latest?.version_number, 2);
    assert.equal(latest?.parent_media_id, "m-parent-1");
    assert.equal(latest?.workflow?.workflow_type, "GENERATION");
    assert.equal(
      ops.some((o) => o.table === "media" && (o.a === "workflow_id" || String(o.a).includes("workflow_id"))),
      false,
      "Must never filter media by workflow_id"
    );
  });

  it("ProjectReadService.getWorkflowByMedia resolves assetId via asset_media without reading media.workflow_id", async () => {
    let queriedAssetId = null;
    const mockDb = {
      assetMedia: {
        findByMedia: async (mediaId) =>
          mediaId === "m-proj-1" ? [{ asset_id: "wf-from-junction", workflow_id: "wf-from-junction", media_id: "m-proj-1", role: "output" }] : [],
        findByAsset: async (assetId) => [{ id: "m-proj-1", asset_id: assetId, workflow_id: assetId, role: "output", url: "https://example.com/1.png", status: "completed" }],
      },
      assets: {
        findById: async (assetId) => {
          queriedAssetId = assetId;
          return { id: assetId, project_id: "proj-1" };
        },
      },
      media: {},
    };

    const service = new ProjectReadService({ db: mockDb });
    service._verifyMediaOwnership = async () => true;

    // Even if media row has NO workflow_id property, getWorkflowByMedia must resolve assetId from asset_media
    const result = await service.getWorkflowByMedia({
      mediaId: "m-proj-1",
      userId: "user-1",
    });

    assert.equal(queriedAssetId, "wf-from-junction");
    assert.equal(result.workflow.id, "wf-from-junction");
    assert.equal(result.items.length, 1);
  });

  it("GenerationService.#buildLibraryPayload caps candidates at 8 (created_at ASC) while preserving pinned primary_media_id without sheet-role pinning", async () => {
    // 12 candidate media rows for wf-many; legacy sheet-tagged item at #10, pinned primary_media_id at #11
    const allCandidates = Array.from({ length: 12 }, (_, idx) => {
      const n = idx + 1;
      const padded = String(n).padStart(2, "0");
      return {
        id: `m-${n}`,
        workflow_id: "wf-many",
        workflowId: "wf-many",
        role: n === 10 ? "sheet" : "output",
        mediaRole: n === 10 ? "sheet" : "output",
        is_primary: n === 11,
        isPrimary: n === 11,
        step_id: n === 10 ? "character_sheet" : "image_generation",
        generation_config_id: "cfg-1",
        url: `https://cdn.example.com/img-${n}.png`,
        width: 1024,
        height: 1024,
        status: "completed",
        create_time: `2026-01-${padded}T00:00:00.000Z`,
        workflow_media_created_at: `2026-01-${padded}T00:00:00.000Z`,
      };
    });

    const mockDb = {
      projects: {
        findByUser: async () => [{ id: "proj-1" }],
      },
      assets: {
        findByProjectsPaginated: async () => ({
          workflows: [
            {
              id: "wf-many",
              project_id: "proj-1",
              session_id: "sess-1",
              display_name: "Hero Asset",
              primary_media_id: "m-11",
              favorited: false,
              workflow_type: "GENERATION",
              create_time: "2026-01-01T00:00:00.000Z",
            },
            {
              id: "wf-unpinned",
              project_id: "proj-1",
              session_id: "sess-1",
              display_name: "Unpinned Generation",
              primary_media_id: null,
              favorited: false,
              workflow_type: "IMAGE",
              create_time: "2026-01-02T00:00:00.000Z",
            },
          ],
          total: 2,
        }),
      },
      assetMedia: {
        findByAssetIds: async () => [
          ...allCandidates,
          {
            id: "m-unpinned-1",
            workflow_id: "wf-unpinned",
            workflowId: "wf-unpinned",
            role: "output",
            mediaRole: "output",
            step_id: "image_generation",
            generation_config_id: "cfg-1",
            url: "https://cdn.example.com/unpinned-1.png",
            width: 1024,
            height: 1024,
            status: "completed",
            create_time: "2026-01-02T00:00:00.000Z",
            workflow_media_created_at: "2026-01-02T00:00:00.000Z",
          },
        ],
      },
      media: {
        findByIds: async (ids) =>
          allCandidates
            .filter((m) => ids.includes(m.id))
            // Intentionally strip workflow_id from media row to prove GenerationService uses workflow.id
            .map(({ workflow_id: _w, workflowId: _wid, ...rest }) => rest),
      },
      configs: {
        findByIdsWithReferences: async () => [
          {
            id: "cfg-1",
            prompt: "cinematic hero portrait",
            model: "nanobana_2",
            aspect_ratio: "1:1",
            generation_type: "TEXT_ONLY",
            seed: 42,
            visibility: "PRIVATE",
            references: [],
          },
        ],
      },
    };

    const service = new GenerationService({ db: mockDb });
    const library = await service.getUserLibrary("user-1", { projectId: "proj-1", limit: 30, offset: 0 });

    assert.equal(library.data.length, 2);
    const entryMany = library.data[0];
    assert.ok(Array.isArray(entryMany.candidates), "Library entry must include candidates array");
    assert.equal(entryMany.candidates.length, 8, "Candidates must be capped at 8 items");

    const candidateIds = entryMany.candidates.map((c) => c.id);
    // Must preserve m-11 (pinned primary_media_id) plus first 7 items in created_at ASC order (no sheet-role pinning)
    assert.deepEqual(candidateIds, ["m-1", "m-2", "m-3", "m-4", "m-5", "m-6", "m-7", "m-11"]);
    assert.equal(entryMany.primary_media?.id, "m-11");
    assert.equal(entryMany.primary_media?.workflow_id, "wf-many");

    // Unpinned workflow has primary_media: null and 1 candidate in candidates
    const entryUnpinned = library.data[1];
    assert.equal(entryUnpinned.primary_media, null);
    assert.equal(entryUnpinned.candidates.length, 1);
    assert.equal(entryUnpinned.candidates[0].id, "m-unpinned-1");
  });

  it("AssetMediaService.resolveOwnedSourceMedia rejects unlinked media (0 asset_media links) with 404", async () => {
    const mockDb = {
      media: {
        findById: async (id) => ({
          id,
          project_id: "proj-1",
          url: "https://cdn.example.com/orphan.png",
          status: "completed",
        }),
      },
      assetMedia: {
        findByMedia: async () => [], // 0 links in asset_media
      },
      assets: {
        findById: async () => null,
      },
    };

    const assetMediaService = new AssetMediaService({
      db: mockDb,
      storageService: {},
      mediaUploadService: { discard: async () => ({}) },
      authService: { verifyMediaOwnership: async () => true, verifyAssetOwnership: async () => true },
    });

    await assert.rejects(
      () => assetMediaService.resolveOwnedSourceMedia({ mediaId: "m-orphan-1", userId: "user-1", projectId: "proj-1" }),
      (err) => err.statusCode === 404
    );
  });

  it("measures payload size on a representative 30-workflow page (primary_media only vs 8-capped candidates vs 20 uncapped)", async () => {
    // Representative 30-workflow page: 10 workflows with 1 media, 15 workflows with 4 media, 5 workflows with 16 media
    const workflows = Array.from({ length: 30 }, (_, idx) => {
      const wfNum = idx + 1;
      return {
        id: `wf-page-${wfNum}`,
        project_id: "proj-bench-1",
        session_id: "sess-bench-1",
        display_name: `Workflow Asset #${wfNum}`,
        primary_media_id: `m-wf-${wfNum}-1`,
        favorited: wfNum % 5 === 0,
        workflow_type: wfNum <= 5 ? "CHARACTER" : "IMAGE",
        create_time: "2026-01-15T12:00:00.000Z",
      };
    });

    const relationRows = [];
    for (let i = 0; i < workflows.length; i++) {
      const wf = workflows[i];
      const count = i < 5 ? 16 : (i < 20 ? 4 : 1);
      for (let j = 1; j <= count; j++) {
        relationRows.push({
          id: `m-wf-${i + 1}-${j}`,
          workflow_id: wf.id,
          workflowId: wf.id,
          role: j === 1 && wf.workflow_type === "CHARACTER" ? "sheet" : "output",
          mediaRole: j === 1 && wf.workflow_type === "CHARACTER" ? "sheet" : "output",
          step_id: j === 1 && wf.workflow_type === "CHARACTER" ? "character_sheet" : "image_generation",
          generation_config_id: "cfg-bench-1",
          url: `https://cdn.example.com/projects/proj-bench-1/${wf.id}/media-${j}.png`,
          width: 1024,
          height: 1024,
          status: "completed",
          create_time: `2026-01-15T12:${String(j).padStart(2, "0")}:00.000Z`,
          workflow_media_created_at: `2026-01-15T12:${String(j).padStart(2, "0")}:00.000Z`,
        });
      }
    }

    const mockDb = {
      projects: {
        findByUser: async () => [{ id: "proj-bench-1" }],
      },
      assets: {
        findByProjectsPaginated: async () => ({ workflows, total: 30 }),
      },
      assetMedia: {
        findByAssetIds: async () => relationRows,
      },
      media: {
        findByIds: async (ids) => relationRows.filter((r) => ids.includes(r.id)),
      },
      configs: {
        findByIdsWithReferences: async () => [
          {
            id: "cfg-bench-1",
            prompt: "A detailed cinematic keyframe of a futuristic floating market at dusk",
            model: "nanobana_2",
            aspect_ratio: "16:9",
            generation_type: "TEXT_ONLY",
            seed: 123456,
            visibility: "PRIVATE",
            references: [],
          },
        ],
      },
    };

    const service = new GenerationService({ db: mockDb });
    const afterPayload = await service.getUserLibrary("user-bench", { projectId: "proj-bench-1", limit: 30, offset: 0 });
    const beforePrimaryOnlyPayload = {
      ...afterPayload,
      data: afterPayload.data.map(({ candidates: _c, ...rest }) => rest),
    };

    const beforeBytes = Buffer.byteLength(JSON.stringify(beforePrimaryOnlyPayload), "utf8");
    const afterBytes = Buffer.byteLength(JSON.stringify(afterPayload), "utf8");
    const uncappedPayload = {
      ...afterPayload,
      data: afterPayload.data.map((entry, idx) => ({
        ...entry,
        candidates: relationRows.filter((r) => r.workflow_id === workflows[idx].id),
      })),
    };
    const uncappedBytes = Buffer.byteLength(JSON.stringify(uncappedPayload), "utf8");

    assert.equal(afterPayload.data.length, 30);
    // Every workflow with 16 items was capped at 8
    for (let i = 0; i < 5; i++) {
      assert.equal(afterPayload.data[i].candidates.length, 8);
    }
    assert.ok(beforeBytes > 0 && afterBytes > beforeBytes);
    assert.ok(
      afterBytes < uncappedBytes,
      `Expected 8-capped payload (${afterBytes} B) < uncapped payload (${uncappedBytes} B); primary-only baseline: ${beforeBytes} B`
    );
  });
});
}

// ─── Source: assetMediaRole.test.js ───
{
describe("asset media role inference", () => {
  it("maps container generation and upload step ids to canonical container roles", () => {
    assert.equal(inferAssetMediaRole({ stepId: "image_generation" }), "output");
    assert.equal(inferAssetMediaRole({ stepId: "video_generation" }), "output");
    assert.equal(inferAssetMediaRole({ stepId: "upload" }), "original");
    assert.equal(inferAssetMediaRole({ stepId: "CAE", workflowType: "UPLOAD" }), "original");
  });

  it("strips legacy CHARACTER_SHEET and ELEMENT_SHEET workflow-type inference from container role helper", () => {
    assert.equal(inferAssetMediaRole({ stepId: "CAE", workflowType: "CHARACTER_SHEET" }), "output");
    assert.equal(inferAssetMediaRole({ stepId: "CAE", workflowType: "ELEMENT_SHEET" }), "output");
    assert.equal(inferAssetMediaRole({ stepId: "anything", workflowType: "ELEMENT" }), "output");
    assert.equal(inferAssetMediaRole({ stepId: "character_sheet" }), "output");
    assert.equal(inferAssetMediaRole({ stepId: "element_sheet" }), "output");
    assert.equal(inferAssetMediaRole({ stepId: "element_reference" }), "output");
  });

  it("accepts explicit valid asset roles (original, output, edit) and falls back to output", () => {
    assert.equal(inferAssetMediaRole({ role: "original", stepId: "image_generation" }), "original");
    assert.equal(inferAssetMediaRole({ role: "edit", stepId: "image_generation" }), "edit");
    assert.equal(inferAssetMediaRole({ role: "output", stepId: "upload" }), "output");
    assert.equal(inferAssetMediaRole({ stepId: "relight" }), "edit");
    assert.equal(inferAssetMediaRole({ role: "detail", stepId: "image_generation" }), "output");
    assert.equal(inferAssetMediaRole({ role: "sheet", stepId: "image_generation" }), "output");
    assert.equal(inferAssetMediaRole({ role: "not-a-role", stepId: "unknown" }), "output");
    assert.deepEqual(ASSET_MEDIA_ROLES, ["original", "output", "edit"]);
  });
});

describe("3-Table Cross-Junction Media Safety (MediaRepository & AssetMediaRepository)", () => {
  it("AssetMediaRepository.deleteByIdAndAsset uses 3-table unlink_asset_media_and_reap_orphan RPC when assetId + rpc available and preserves shared media", async () => {
    const rpcCalls = [];
    let directMediaDeleteCalled = false;
    const repo = new AssetMediaRepository();
    repo.client = () => ({
      rpc: async (fn, params) => {
        rpcCalls.push({ fn, params });
        return {
          data: { unlinked: true, is_orphan: false, remaining_links: 1, storage_url: null },
          error: null,
        };
      },
      from: (table) => {
        if (table === "media") {
          return {
            delete: () => ({
              eq: async () => {
                directMediaDeleteCalled = true;
                return { error: null };
              },
            }),
          };
        }
        throw new Error(`unexpected direct table access: ${table}`);
      },
    });

    const res = await repo.deleteByIdAndAsset("media-shared-1", "wf-upload-1");
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].fn, "unlink_asset_media_and_reap_orphan");
    assert.deepEqual(rpcCalls[0].params, {
      p_asset_id: "wf-upload-1",
      p_media_id: "media-shared-1",
      p_role: null,
    });
    assert.equal(directMediaDeleteCalled, false, "must not directly delete public.media when RPC preserves shared media");
    assert.equal(res.deleted, false);
    assert.equal(res.remainingLinks, 1);
  });

  it("AssetMediaRepository.deleteByIdAndAsset fallback refuses to delete public.media while linked in character_media or element_media, and deletes only when all 3 junction tables have 0 links", async () => {
    const counts = { asset_media: 0, character_media: 1, element_media: 0 };
    const mediaDeleted = [];
    const assetUnlinked = [];

    const repo = new AssetMediaRepository();
    repo.client = () => ({
      from: (table) => ({
        delete: () => ({
          eq: (col, val) => {
            if (table === "asset_media") {
              assert.equal(col, "asset_id");
              return {
                eq: async (_col2, val2) => {
                  assetUnlinked.push({ assetId: val, mediaId: val2 });
                  return { error: null };
                },
              };
            }
            if (table === "media") {
              mediaDeleted.push(val);
              return Promise.resolve({ error: null });
            }
            throw new Error(`unexpected delete on ${table}`);
          },
        }),
        select: () => ({
          eq: async () => ({ count: counts[table] ?? 0, error: null }),
        }),
      }),
    });

    // 1. Linked in character_media -> media row MUST be preserved!
    const keptByChar = await repo.deleteByIdAndAsset("m-shared", "wf-1");
    assert.equal(keptByChar.deleted, false);
    assert.equal(keptByChar.remainingLinks, 1);
    assert.deepEqual(mediaDeleted, []);
    assert.equal(assetUnlinked.length, 1);

    // 2. Linked in element_media -> media row MUST be preserved!
    counts.character_media = 0;
    counts.element_media = 1;
    const keptByElem = await repo.deleteByIdAndAsset("m-shared", null);
    assert.equal(keptByElem.deleted, false);
    assert.equal(keptByElem.remainingLinks, 1);
    assert.deepEqual(mediaDeleted, []);

    // 3. 0 links across all 3 tables -> media row IS deleted!
    counts.element_media = 0;
    const deleted = await repo.deleteByIdAndAsset("m-shared", "wf-1");
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.remainingLinks, 0);
    assert.deepEqual(mediaDeleted, ["m-shared"]);
  });

  it("AssetMediaRepository.countLinksForMedia sums across asset_media, character_media, and element_media in both DB and JS fallback modes", async () => {
    // A. DB client mode sums all 3 tables
    const dbRepo = new AssetMediaRepository();
    dbRepo.client = () => ({
      from: (table) => ({
        select: () => ({
          eq: async () => {
            if (table === "asset_media") return { count: 1, error: null };
            if (table === "character_media") return { count: 2, error: null };
            if (table === "element_media") return { count: 1, error: null };
            return { count: 0, error: null };
          },
        }),
      }),
    });

    assert.equal(await dbRepo.countLinksForMedia("m-3table"), 4);
    assert.equal(await dbRepo.countLinksForMedia("m-3table", { assetOnly: true }), 1);

    // B. Memory/JS fallback mode with sibling repos sums all 3 tables and blocks orphan reaping when linked in character_media
    AssetMediaRepository.enableTestMemoryFallback();
    AssetMediaRepository.clearMemory();
    try {
      const memRepo = new AssetMediaRepository();
      await memRepo.linkMedia({ assetId: "wf-1", mediaId: "m-mem-shared", role: "original" });
      const fakeCharRepo = { countLinksForMedia: async (id) => (id === "m-mem-shared" ? 1 : 0) };
      const fakeElemRepo = { countLinksForMedia: async () => 0 };

      assert.equal(
        await memRepo.countLinksForMedia("m-mem-shared", {
          characterMediaRepo: fakeCharRepo,
          elementMediaRepo: fakeElemRepo,
        }),
        2
      );

      const reapRes = await memRepo.unlinkAndReapOrphan({
        assetId: "wf-1",
        mediaId: "m-mem-shared",
        characterMediaRepo: fakeCharRepo,
        elementMediaRepo: fakeElemRepo,
      });
      assert.equal(reapRes.unlinked, true);
      assert.equal(reapRes.is_orphan, false, "must NOT mark orphan when still linked in character_media");
      assert.equal(reapRes.remaining_links, 1);
    } finally {
      AssetMediaRepository.clearMemory();
      AssetMediaRepository.disableTestMemoryFallback();
    }
  });
});
}

// ─── Source: workflowMediaRoleResolution.test.js ───
{
describe("workflow_media role-based domain resolution", () => {
  const originals = {};

  beforeEach(() => {
    originals.characters = db.characters;
    originals.media = db.media;
  });

  afterEach(() => {
    db.characters = originals.characters;
    db.media = originals.media;
  });

  it("CharacterMediaService.uploadSheetMedia attaches sheet media in character_media with pure role='sheet' (no is_primary)", async () => {
    let attached = null;
    const service = new CharacterMediaService({
      mediaUploadService: {
        upload: async ({ files }) => ({
          uploaded: [{ url: files[0], width: 1344, height: 768, storageKey: "user-1/character-sheets/new.png" }],
        }),
        discard: async () => ({}),
      },
      assertOwns: async () => ({ id: "char-1", project_id: "proj-1", user_id: "user-1" }),
      db: {
        media: {
          createMedia: async (payload) => ({ id: "sheet-media-1", ...payload }),
          deleteById: async () => true,
        },
        characters: {
          findByCharacterId: async () => ({ id: "char-1", project_id: "proj-1", user_id: "user-1" }),
          updateCharacterFields: async () => ({}),
        },
        characterMedia: {
          attachMedia: async (payload) => {
            attached = payload;
            return { ...payload, is_existing: false };
          },
        },
      },
      storageService: {},
    });

    const res = await service.uploadSheetMedia({
      characterId: "char-1",
      imageUrl: "https://source.example.com/new.png",
      userId: "user-1",
    });

    assert.equal(res.ok, true);
    assert.equal(attached.characterId, "char-1");
    assert.equal(attached.mediaId, "sheet-media-1");
    assert.equal(attached.role, "sheet");
    assert.equal("autoPrimary" in attached, false);
    assert.equal(res.media.role, "sheet");
    assert.equal("is_primary" in res.media, false);
    assert.equal("isPrimary" in res.media, false);
  });

  it("CharacterMediaService.removeDetailMedia accepts detail rows identified by role", async () => {
    let reaped = false;
    const service = new CharacterMediaService({
      mediaUploadService: { upload: async () => ({}) },
      assertOwns: async () => ({ id: "char-1", user_id: "user-1" }),
      db: {
        characters: {
          findByCharacterId: async () => ({ id: "char-1", user_id: "user-1" }),
        },
        media: {
          findById: async () => ({
            id: "detail-media",
            step_id: "image_generation",
            mediaRole: "detail",
            url: null,
          }),
        },
        characterMedia: {
          findByMedia: async () => [{ character_id: "char-1", media_id: "detail-media", role: "detail" }],
          unlinkAndReapOrphan: async () => {
            reaped = true;
            return { unlinked: true, is_orphan: true, storage_url: null };
          },
        },
      },
      storageService: {},
    });

    const result = await service.removeDetailMedia({
      characterId: "char-1",
      mediaId: "detail-media",
      userId: "user-1",
    });

    assert.equal(result.ok, true);
    assert.equal(reaped, true);
  });
});
}

// ─── Source: workflowPrimaryMediaCanonicalContract.test.js ───
{
describe("Generic Asset Primary Media — Centralize and Reuse Canonical Contract", () => {
    function createMockDb() {
        const assets = [];
        const elements = [];
        const media = [];
        const assetMedia = [];
        const elementMedia = [];
        let writtenAssetPrimaryMediaId = false;

        return {
            assets: {
                createAsset: async (payload) => {
                    const row = { id: `wf-${assets.length + 1}`, ...payload };
                    assets.push(row);
                    return row;
                },
                findById: async (id) => assets.find((w) => w.id === id) || null,
                getPrimaryMediaUrl: async (assetId) => {
                    const link = assetMedia.find((am) => am.asset_id === assetId && am.is_primary === true);
                    if (!link) return null;
                    const m = media.find((med) => med.id === link.media_id);
                    return m?.url || null;
                },
                updateFields: async (assetId, fields) => {
                    if ("primary_media_id" in fields) {
                        writtenAssetPrimaryMediaId = true;
                    }
                    const asset = assets.find((w) => w.id === assetId);
                    if (asset) Object.assign(asset, fields);
                    return asset || { id: assetId, ...fields };
                },
                wasPrimaryMediaIdColumnWritten: () => writtenAssetPrimaryMediaId,
            },
            elements: {
                create: async (payload) => {
                    const row = { id: `00000000-0000-0000-0000-00000000000${elements.length + 1}`, ...payload };
                    elements.push(row);
                    return row;
                },
                resolveRecord: async (id) => elements.find((e) => e.id === id || e.workflow_id === id) || null,
                findById: async (id) => elements.find((e) => e.id === id) || null,
                update: async (id, patch) => {
                    const el = elements.find((e) => e.id === id || e.workflow_id === id);
                    if (!el) return null;
                    Object.assign(el, patch);
                    return el;
                },
            },
            media: {
                createMedia: async (payload) => {
                    const row = { id: `media-${media.length + 1}`, status: "completed", url: "https://example.com/m.png", ...payload };
                    media.push(row);
                    return row;
                },
                findById: async (id) => media.find((m) => m.id === id) || null,
                findWithContext: async (id) => {
                    const m = media.find((item) => item.id === id);
                    if (!m) return null;
                    return { ...m, workflow: { session_id: "s-1" } };
                },
                findByAsset: async (assetId) => {
                    const links = assetMedia.filter((am) => am.asset_id === assetId);
                    return links.map((l) => {
                        const m = media.find((med) => med.id === l.media_id);
                        return { ...(m || {}), role: l.role, is_primary: l.is_primary };
                    });
                },
            },
            assetMedia: {
                linkMedia: async ({ assetId, workflowId, mediaId, role, is_primary, isPrimary }) => {
                    const targetAssetId = assetId || workflowId;
                    const resolvedPrimary = Boolean(is_primary ?? isPrimary ?? false);
                    if (resolvedPrimary) {
                        for (const am of assetMedia) {
                            if (am.asset_id === targetAssetId) am.is_primary = false;
                        }
                    }
                    const row = { asset_id: targetAssetId, workflow_id: targetAssetId, media_id: mediaId, role: role || "detail", is_primary: resolvedPrimary };
                    assetMedia.push(row);
                    return row;
                },
                getPrimaryMedia: async (assetId) => {
                    return assetMedia.find((am) => am.asset_id === assetId && am.is_primary === true) || null;
                },
                findByAsset: async (assetId) => {
                    return assetMedia.filter((am) => am.asset_id === assetId);
                },
                findByMedia: async (mediaId) => {
                    return assetMedia.filter((am) => am.media_id === mediaId);
                },
                isMediaLinkedToAsset: async ({ assetId, workflowId, mediaId }) => {
                    const targetAssetId = assetId || workflowId;
                    return assetMedia.some((am) => am.asset_id === targetAssetId && am.media_id === mediaId);
                },
                setPrimaryMedia: async ({ assetId, workflowId, mediaId }) => {
                    const targetAssetId = assetId || workflowId;
                    for (const am of assetMedia) {
                        if (am.asset_id === targetAssetId) {
                            am.is_primary = (am.media_id === mediaId);
                        }
                    }
                    return { asset_id: targetAssetId, workflow_id: targetAssetId, media_id: mediaId, is_primary: true };
                },
                clearPrimaryMedia: async ({ assetId, workflowId }) => {
                    const targetAssetId = assetId || workflowId;
                    for (const am of assetMedia) {
                        if (am.asset_id === targetAssetId) {
                            am.is_primary = false;
                        }
                    }
                    return { asset_id: targetAssetId, workflow_id: targetAssetId, cleared: true };
                },
                setPrimaryMediaIfNone: async ({ assetId, workflowId, mediaId }) => {
                    const targetAssetId = assetId || workflowId;
                    const hasPrimary = assetMedia.some((am) => am.asset_id === targetAssetId && am.is_primary === true);
                    if (hasPrimary) return false;
                    for (const am of assetMedia) {
                        if (am.asset_id === targetAssetId && am.media_id === mediaId) {
                            am.is_primary = true;
                            return true;
                        }
                    }
                    return false;
                },
                unlinkAndReapOrphan: async ({ assetId, workflowId, mediaId }) => {
                    const targetAssetId = assetId || workflowId;
                    const idx = assetMedia.findIndex((am) => am.asset_id === targetAssetId && am.media_id === mediaId);
                    if (idx === -1) return { unlinked: false, is_orphan: false };
                    const [removed] = assetMedia.splice(idx, 1);
                    const remaining = assetMedia.filter((am) => am.media_id === mediaId).length;
                    return {
                        unlinked: true,
                        is_orphan: remaining === 0,
                        was_primary: Boolean(removed.is_primary),
                    };
                },
                unlink: async ({ assetId, workflowId, mediaId }) => {
                    const targetAssetId = assetId || workflowId;
                    const idx = assetMedia.findIndex((am) => am.asset_id === targetAssetId && am.media_id === mediaId);
                    if (idx !== -1) assetMedia.splice(idx, 1);
                    return { unlinked: idx !== -1 };
                },
            },
            elementMedia: {
                attachMedia: async ({ elementId, mediaId, autoCover = true }) => {
                    const hasCover = elementMedia.some((em) => em.element_id === elementId && em.is_cover === true);
                    const isCover = Boolean(autoCover && !hasCover);
                    const row = { element_id: elementId, media_id: mediaId, is_cover: isCover, is_existing: false };
                    elementMedia.push(row);
                    return row;
                },
                getCoverMedia: async (elementId) => {
                    const link = elementMedia.find((em) => em.element_id === elementId && em.is_cover === true);
                    if (!link) return null;
                    const m = media.find((med) => med.id === link.media_id);
                    return { ...link, url: m?.url || null };
                },
                findByElement: async (elementId) => {
                    return elementMedia
                        .filter((em) => em.element_id === elementId)
                        .map((link) => {
                            const m = media.find((med) => med.id === link.media_id);
                            return { ...(m || {}), ...link };
                        });
                },
                setCoverMedia: async (elementId, mediaId) => {
                    for (const em of elementMedia) {
                        if (em.element_id === elementId) em.is_cover = em.media_id === mediaId;
                    }
                    return { element_id: elementId, media_id: mediaId, is_cover: true };
                },
                clearCoverMedia: async (elementId) => {
                    for (const em of elementMedia) {
                        if (em.element_id === elementId) em.is_cover = false;
                    }
                },
                unlinkAndReapOrphan: async (elementId, mediaId) => {
                    const idx = elementMedia.findIndex((em) => em.element_id === elementId && em.media_id === mediaId);
                    if (idx === -1) return { unlinked: false, is_orphan: false, storage_url: null, was_cover: false };
                    const [removed] = elementMedia.splice(idx, 1);
                    const remaining = elementMedia.filter((em) => em.media_id === mediaId).length;
                    return { unlinked: true, is_orphan: remaining === 0, storage_url: null, was_cover: Boolean(removed.is_cover) };
                },
            },
            _store: { assets, elements, media, assetMedia, elementMedia },
        };
    }

    function createMockAuthService(ownedAssets = new Set(), ownedMedia = new Set()) {
        return {
            verifyAssetOwnership: async (assetId, userId) => {
                if (!userId) return true;
                return ownedAssets.has(`${userId}:${assetId}`);
            },
            verifyMediaOwnership: async (mediaId, userId) => {
                if (!userId) return true;
                return ownedMedia.has(`${userId}:${mediaId}`);
            },
        };
    }

    it("1. AssetMediaService.setPrimaryMedia atomically switches primary and never writes to assets.primary_media_id", async () => {
        const mockDb = createMockDb();
        const authService = createMockAuthService(new Set(["u1:wf-1"]), new Set(["u1:m1", "u1:m2"]));
        const service = new AssetMediaService({ db: mockDb, authService, mediaUploadService: { discard: async () => ({}) } });

        // Setup asset and two linked media items
        mockDb._store.assets.push({ id: "wf-1", user_id: "u1" });
        mockDb._store.media.push({ id: "m1", status: "completed", url: "https://example.com/1.png" });
        mockDb._store.media.push({ id: "m2", status: "completed", url: "https://example.com/2.png" });
        mockDb._store.assetMedia.push({ asset_id: "wf-1", workflow_id: "wf-1", media_id: "m1", is_primary: true, role: "detail" });
        mockDb._store.assetMedia.push({ asset_id: "wf-1", workflow_id: "wf-1", media_id: "m2", is_primary: false, role: "detail" });

        // Explicit primary switch to m2
        const result = await service.setPrimaryMedia({ assetId: "wf-1", mediaId: "m2", userId: "u1" });

        assert.equal(result.is_primary, true);
        assert.equal(result.primaryMediaId, "m2");
        assert.equal(result.primary_media_id, "m2");

        const am1 = mockDb._store.assetMedia.find((am) => am.media_id === "m1");
        const am2 = mockDb._store.assetMedia.find((am) => am.media_id === "m2");
        assert.equal(am1.is_primary, false, "Previous primary must be demoted");
        assert.equal(am2.is_primary, true, "New primary must be promoted");

        // Verify no write to removed assets.primary_media_id column
        assert.equal(mockDb.assets.wasPrimaryMediaIdColumnWritten(), false, "Never write to assets.primary_media_id");
    });

    it("2. AssetMediaService: mediaId: null explicitly clears primary media", async () => {
        const mockDb = createMockDb();
        const authService = createMockAuthService(new Set(["u1:wf-1"]), new Set());
        const service = new AssetMediaService({ db: mockDb, authService, mediaUploadService: { discard: async () => ({}) } });

        mockDb._store.assets.push({ id: "wf-1", user_id: "u1" });
        mockDb._store.assetMedia.push({ asset_id: "wf-1", workflow_id: "wf-1", media_id: "m1", is_primary: true, role: "detail" });

        // Set with explicit null
        const result = await service.setPrimaryMedia({ assetId: "wf-1", mediaId: null, userId: "u1" });
        assert.equal(result.is_primary, false);
        assert.equal(result.primaryMediaId, null);

        const am1 = mockDb._store.assetMedia.find((am) => am.media_id === "m1");
        assert.equal(am1.is_primary, false, "Primary media must be cleared");

        // Direct clearPrimaryMedia method also works
        const clearRes = await service.clearPrimaryMedia({ assetId: "wf-1", userId: "u1" });
        assert.equal(clearRes.is_primary, false);
        assert.equal(clearRes.primaryMediaId, null);
    });

    it("3. AssetMediaService rejects cross-tenant access with 404 per project rules", async () => {
        const mockDb = createMockDb();
        // user "attacker" does not own wf-1
        const authService = createMockAuthService(new Set(["legit-user:wf-1"]), new Set(["attacker:m1"]));
        const service = new AssetMediaService({ db: mockDb, authService, mediaUploadService: { discard: async () => ({}) } });

        mockDb._store.assets.push({ id: "wf-1", user_id: "legit-user" });
        mockDb._store.media.push({ id: "m1", status: "completed", url: "https://example.com/1.png" });

        await assert.rejects(
            async () => {
                await service.setPrimaryMedia({ assetId: "wf-1", mediaId: "m1", userId: "attacker" });
            },
            (err) => {
                assert.equal(err.statusCode, 404, "Cross-tenant access must return 404, never 403");
                return true;
            }
        );
    });

    it("4. AssetMediaService rejects media that does not belong to the asset with 400 or 403", async () => {
        const mockDb = createMockDb();
        const authService = createMockAuthService(new Set(["u1:wf-1"]), new Set(["u1:m-foreign"]));
        const service = new AssetMediaService({ db: mockDb, authService, mediaUploadService: { discard: async () => ({}) } });

        mockDb._store.assets.push({ id: "wf-1", user_id: "u1" });
        mockDb._store.media.push({ id: "m-foreign", status: "completed", url: "https://example.com/foreign.png" });
        // Notice m-foreign is NOT linked to wf-1 in assetMedia

        await assert.rejects(
            async () => {
                await service.setPrimaryMedia({ assetId: "wf-1", mediaId: "m-foreign", userId: "u1" });
            },
            (err) => {
                assert.ok(err.statusCode === 400 || err.statusCode === 403, "Foreign media must be rejected");
                return true;
            }
        );
    });

    it("5. AssetMediaRepository.setPrimaryMedia propagates genuine database failures", async () => {
        const repo = new AssetMediaRepository();
        repo._isMemoryMode = () => false;

        const fakeError = new Error("connection to database lost");
        fakeError.code = "08006"; // PostgreSQL connection failure

        repo._getClientOrThrow = () => ({
            rpc: async () => ({ data: null, error: fakeError }),
            from: () => {
                throw new Error("Should not reach fallback on genuine DB failure");
            },
        });

        await assert.rejects(
            async () => {
                await repo.setPrimaryMedia({ assetId: "wf-1", mediaId: "m-1" });
            },
            (err) => {
                assert.equal(err.message, "connection to database lost");
                assert.equal(err.code, "08006");
                return true;
            }
        );
    });

    it("6. Element PATCH /api/v2/elements/:id with coverMediaId switches Cover atomically", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestElementMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: async () => true });

        const { element } = await elementService.createElement({
            name: "Dragon Statue",
            projectId: "proj-1",
            userId: "user-1",
        });

        // Add 2 reference images
        const img1 = await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/cover1.png",
            userId: "user-1",
        });
        const img2 = await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/detail2.png",
            userId: "user-1",
        });

        // Initially img1 is Cover
        assert.equal(img1.media.is_cover, true);

        // Explicit switch to img2 using coverMediaId
        const updated = await elementService.updateElement(
            element.id,
            { coverMediaId: img2.media.id },
            "user-1"
        );

        assert.equal(updated.coverMediaId, img2.media.id);
        assert.equal(updated.cover_media_url, "https://example.com/detail2.png");

        const coverRelations = mockDb._store.elementMedia.filter((em) => em.is_cover === true);
        assert.equal(coverRelations.length, 1, "Exactly one cover relation allowed");
        assert.equal(coverRelations[0].media_id, img2.media.id);
    });

    it("7. Element PATCH without coverMediaId strictly preserves current Cover", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestElementMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: async () => true });

        const { element } = await elementService.createElement({
            name: "Ancient Shield",
            description: "Old shield description",
            projectId: "proj-1",
            userId: "user-1",
        });

        await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/shield.png",
            userId: "user-1",
        });

        // PATCH description only (coverMediaId omitted)
        const updated = await elementService.updateElement(
            element.id,
            { description: "New shield description" },
            "user-1"
        );

        assert.equal(updated.description, "New shield description");
        assert.equal(updated.cover_media_url, "https://example.com/shield.png", "Cover must remain unchanged when coverMediaId is omitted");
    });

    it("8. Element PATCH with coverMediaId: null explicitly clears the Cover", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestElementMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: async () => true });

        const { element } = await elementService.createElement({
            name: "Mystic Ring",
            projectId: "proj-1",
            userId: "user-1",
        });

        await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/ring.png",
            userId: "user-1",
        });

        // Explicit clear via coverMediaId: null
        const cleared = await elementService.updateElement(
            element.id,
            { coverMediaId: null },
            "user-1"
        );

        assert.equal(cleared.cover_media_url, null);
        assert.equal(cleared.coverMediaId, null);

        const covers = mockDb._store.elementMedia.filter((em) => em.is_cover === true);
        assert.equal(covers.length, 0, "No cover media after explicit null");
    });

    it("9. Initial assignment (first upload) does NOT overwrite an established cover", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestElementMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: async () => true });

        const { element } = await elementService.createElement({
            name: "Crystal Bow",
            projectId: "proj-1",
            userId: "user-1",
        });

        // First upload becomes Cover
        const first = await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/bow1.png",
            userId: "user-1",
        });
        assert.equal(first.media.is_cover, true);

        // Second upload must NOT overwrite Cover
        const second = await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/bow2.png",
            userId: "user-1",
        });
        assert.equal(second.media.is_cover, false, "Subsequent upload must not become cover");

        const coverLinks = mockDb._store.elementMedia.filter((em) => em.is_cover === true);
        assert.equal(coverLinks.length, 1);
        assert.equal(coverLinks[0].media_id, first.media.id);
    });

    it("10. Deleting cover media does NOT auto-promote another media; cover_media_url becomes null", async () => {
        const mockDb = createMockDb();
        const mediaService = createTestElementMediaService(mockDb);
        const elementService = new ElementService({ db: mockDb, mediaService, assertOwns: async () => true });

        const { element } = await elementService.createElement({
            name: "Staff of Ages",
            projectId: "proj-1",
            userId: "user-1",
        });

        const cover = await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/staff_cover.png",
            userId: "user-1",
        });
        await mediaService.addReferenceMedia({
            elementId: element.id,
            imageUrl: "https://example.com/staff_detail.png",
            userId: "user-1",
        });

        // Delete the Cover
        await mediaService.removeReferenceMedia({
            elementId: element.id,
            mediaId: cover.media.id,
            userId: "user-1",
        });

        const refreshed = await elementService.getElementById(element.id);
        assert.equal(refreshed.cover_media_url, null, "Deleting Cover must leave cover_media_url: null");

        const coverLinks = mockDb._store.elementMedia.filter((em) => em.is_cover === true);
        assert.equal(coverLinks.length, 0, "Zero auto-promotion; no media is marked cover");
    });

    it("11. Controller PATCH /api/workflows/:id/primary-media supports primaryMediaId in req.body", async () => {
        const { setPrimaryMedia } = await import("../../../src/systems/media/internal/assets/controllers/assetsController.js");
        const { assetService } = await import("../../../src/container.js");

        let invokedParams = null;
        const originalSetPrimary = assetService.setPrimaryMedia;
        assetService.setPrimaryMedia = async (params) => {
            invokedParams = params;
            return { primary_media_id: params.mediaId, primaryMediaId: params.mediaId };
        };

        try {
            let jsonResponse = null;
            let statusCode = 200;
            const req = {
                params: { id: "wf-ctrl-test" },
                body: { primaryMediaId: "media-uuid-999" },
                user: { id: "user-test" },
            };
            const res = {
                status: (code) => { statusCode = code; return res; },
                json: (payload) => { jsonResponse = payload; return res; },
            };

            await setPrimaryMedia(req, res);

            assert.equal(statusCode, 200);
            assert.equal(invokedParams?.mediaId, "media-uuid-999");
            assert.equal(jsonResponse?.ok, true);
            assert.equal(jsonResponse?.primaryMediaId, "media-uuid-999");
            assert.equal(jsonResponse?.primary_media_id, "media-uuid-999");
        } finally {
            assetService.setPrimaryMedia = originalSetPrimary;
        }
    });
});
function createTestElementMediaService(mockDb) {
    const mockUploadService = {
        upload: async ({ files }) => ({
            uploaded: files.map((f, idx) => {
                const url = typeof f === "string" ? f : (f?.url || "https://example.com/uploaded.png");
                return { storageKey: `key-${idx + 1}`, url };
            }),
        }),
        discard: async () => ({}),
    };
    return new ElementMediaService({
        db: mockDb,
        storageService: {},
        mediaUploadService: mockUploadService,
        assertOwns: async () => true,
    });
}
}

// ─── Source: sharedMediaConcurrencySafetyBoundary.test.js ───
{
/**
 * Concurrency Safety & Orphan Cleanup Boundary Tests
 *
 * Tests the race conditions identified in the verification audit:
 * 1. Two concurrent unlink requests for the same media.
 * 2. An attach racing with the final unlink and orphan cleanup.
 * 3. An attach completing before cleanup starts.
 * 4. The existing shared-media invariant: deleting workflow A's association preserves workflow B's association and asset.
 * 5. A genuine orphan being cleaned up exactly once.
 */
describe("Shared-Media Concurrency Safety & Atomic Orphan Cleanup", () => {
  beforeEach(() => {
    AssetMediaRepository.enableTestMemoryFallback();
    AssetMediaRepository.clearMemory();
  });

  it("TEST 1: Two concurrent unlinks of the same media execute safely and reap storage exactly once", async () => {
    const repo = new AssetMediaRepository();
    const mediaId = "media-concurrent-1";
    const wfId = "wf-concurrent-1";
    const userId = "user-1";
    const storageUrl = "https://storage.local/media-concurrent-1.png";

    await repo.linkMedia({ assetId: wfId, mediaId, role: "output" });

    const deletedStorage = [];
    const mediaStore = new Map([[mediaId, { id: mediaId, url: storageUrl }]]);

    const mockDb = {
      assetMedia: repo,
      media: {
        findById: async (id) => mediaStore.get(id) || null,
        deleteById: async (id) => {
          mediaStore.delete(id);
          return { id };
        },
      },
      assets: {
        findById: async () => ({ id: wfId, primary_media_id: null }),
        deleteById: async () => {},
        updatePrimaryMedia: async () => {},
      },
    };

    const mockStorage = {
      deleteByUrl: async (url) => {
        // Simulate real network latency on storage delete
        await new Promise((resolve) => setTimeout(resolve, 10));
        deletedStorage.push(url);
      },
    };

    const mockAuth = {
      verifyAssetOwnership: async () => true,
      verifyMediaOwnership: async () => true,
    };

    const service = new AssetMediaService({
      db: mockDb,
      storageService: mockStorage,
      authService: mockAuth,
      mediaUploadService: { discard: async () => ({}) },
    });

    // Fire two simultaneous deleteMedia requests for the exact same media
    const [res1, res2] = await Promise.all([
      service.deleteMedia({ assetId: wfId, mediaId, userId }),
      service.deleteMedia({ assetId: wfId, mediaId, userId }),
    ]);

    // Storage file must be deleted EXACTLY ONCE
    assert.equal(
      deletedStorage.length,
      1,
      `Storage file must be deleted exactly once across concurrent unlinks, but was deleted ${deletedStorage.length} times`
    );

    // Exactly one call should report having deleted the media record
    const deleteSuccessCount = [res1.deleted, res2.deleted].filter(Boolean).length;
    assert.equal(
      deleteSuccessCount,
      1,
      `Exactly one caller must report deleted=true, but ${deleteSuccessCount} did`
    );
  });

  it("TEST 2: An attach racing with the final unlink preserves the media row and storage asset", async () => {
    const repo = new AssetMediaRepository();
    const mediaId = "media-race-attach";
    const wfA = "wf-race-a";
    const wfB = "wf-race-b";
    const userId = "user-1";
    const storageUrl = "https://storage.local/media-race-attach.png";

    // Media initially linked only to wfA
    await repo.linkMedia({ assetId: wfA, mediaId, role: "output" });

    const deletedStorage = [];
    const mediaStore = new Map([[mediaId, { id: mediaId, url: storageUrl }]]);

    // Hook unlink to simulate a concurrent attach occurring during the unlink process
    const originalUnlink = repo.unlink.bind(repo);
    let attachDone = false;

    const mockDb = {
      assetMedia: repo,
      media: {
        findById: async (id) => mediaStore.get(id) || null,
        deleteById: async (id) => {
          mediaStore.delete(id);
          return { id };
        },
      },
      assets: {
        findById: async () => ({ id: wfA, primary_media_id: null }),
        deleteById: async () => {},
        updatePrimaryMedia: async () => {},
      },
    };

    const mockStorage = {
      deleteByUrl: async (url) => {
        deletedStorage.push(url);
      },
    };

    const mockAuth = {
      verifyAssetOwnership: async () => true,
      verifyMediaOwnership: async () => true,
    };

    const service = new AssetMediaService({
      db: mockDb,
      storageService: mockStorage,
      authService: mockAuth,
      mediaUploadService: { discard: async () => ({}) },
    });

    // Simulate concurrent attach to Asset B racing with the unlink-and-reap operation
    const originalReap = repo.unlinkAndReapOrphan.bind(repo);
    repo.unlinkAndReapOrphan = async (args) => {
      // Concurrent attach races in: Asset B establishes its association
      await repo.linkMedia({ assetId: wfB, mediaId, role: "reference" });
      attachDone = true;
      return originalReap(args);
    };

    const result = await service.deleteMedia({ assetId: wfA, mediaId, userId });

    // Since Asset B attached the media, it is NOT an orphan
    assert.equal(attachDone, true, "Concurrent attach must have executed");
    assert.equal(result.deleted, false, "Media must NOT be reported as deleted when racing attach references it");
    assert.equal(deletedStorage.length, 0, "Storage file must NOT be deleted when a concurrent attach holds a reference");
    assert.equal(mediaStore.has(mediaId), true, "Media database row must remain in media table");

    const linksB = await repo.findByAsset(wfB);
    assert.equal(linksB.some((r) => r.media_id === mediaId), true, "Asset B must still hold active association");
  });

  it("TEST 3: An attach completing before cleanup starts preserves shared media", async () => {
    const repo = new AssetMediaRepository();
    const mediaId = "media-attach-before";
    const wfA = "wf-ab-1";
    const wfB = "wf-ab-2";
    const userId = "user-1";
    const storageUrl = "https://storage.local/media-attach-before.png";

    await repo.linkMedia({ assetId: wfA, mediaId, role: "output" });
    await repo.linkMedia({ assetId: wfB, mediaId, role: "detail" });

    const deletedStorage = [];
    const mediaStore = new Map([[mediaId, { id: mediaId, url: storageUrl }]]);

    const mockDb = {
      assetMedia: repo,
      media: {
        findById: async (id) => mediaStore.get(id) || null,
        deleteById: async (id) => {
          mediaStore.delete(id);
          return { id };
        },
      },
      assets: {
        findById: async () => ({ id: wfA, primary_media_id: null }),
        deleteById: async () => {},
        updatePrimaryMedia: async () => {},
      },
    };

    const mockStorage = {
      deleteByUrl: async (url) => {
        deletedStorage.push(url);
      },
    };

    const mockAuth = {
      verifyAssetOwnership: async () => true,
      verifyMediaOwnership: async () => true,
    };

    const service = new AssetMediaService({
      db: mockDb,
      storageService: mockStorage,
      authService: mockAuth,
      mediaUploadService: { discard: async () => ({}) },
    });

    const result = await service.deleteMedia({ assetId: wfA, mediaId, userId });

    assert.equal(result.deleted, false);
    assert.equal(deletedStorage.length, 0);
    assert.equal(mediaStore.has(mediaId), true);
    assert.equal(await repo.countLinksForMedia(mediaId), 1);
  });

  it("TEST 4: Removing asset A's association preserves asset B's association and asset", async () => {
    const repo = new AssetMediaRepository();
    const mediaId = "media-shared-preserve";
    const wfA = "wf-preserve-a";
    const wfB = "wf-preserve-b";
    const userId = "user-1";
    const storageUrl = "https://storage.local/media-shared-preserve.png";

    await repo.linkMedia({ assetId: wfA, mediaId, role: "output" });
    await repo.linkMedia({ assetId: wfB, mediaId, role: "reference" });

    const deletedStorage = [];
    const mediaStore = new Map([[mediaId, { id: mediaId, url: storageUrl }]]);

    const mockDb = {
      assetMedia: repo,
      media: {
        findById: async (id) => mediaStore.get(id) || null,
        deleteById: async (id) => {
          mediaStore.delete(id);
          return { id };
        },
      },
      assets: {
        findById: async () => ({ id: wfA, primary_media_id: null }),
        deleteById: async () => {},
        updatePrimaryMedia: async () => {},
      },
    };

    const mockStorage = {
      deleteByUrl: async (url) => {
        deletedStorage.push(url);
      },
    };

    const mockAuth = {
      verifyAssetOwnership: async () => true,
      verifyMediaOwnership: async () => true,
    };

    const service = new AssetMediaService({
      db: mockDb,
      storageService: mockStorage,
      authService: mockAuth,
      mediaUploadService: { discard: async () => ({}) },
    });

    const result = await service.deleteMedia({ assetId: wfA, mediaId, userId });

    assert.equal(result.deleted, false);
    assert.equal(deletedStorage.length, 0);
    assert.equal(mediaStore.has(mediaId), true);

    const wfBLinks = await repo.findByAsset(wfB);
    assert.equal(wfBLinks.some((l) => l.media_id === mediaId), true);

    const wfALinks = await repo.findByAsset(wfA);
    assert.equal(wfALinks.some((l) => l.media_id === mediaId), false);
  });

  it("TEST 5: A genuine orphan is cleaned up exactly once and storage is deleted", async () => {
    const repo = new AssetMediaRepository();
    const mediaId = "media-orphan-clean";
    const wfA = "wf-orphan-only";
    const userId = "user-1";
    const storageUrl = "https://storage.local/media-orphan-clean.png";

    await repo.linkMedia({ assetId: wfA, mediaId, role: "output" });

    const deletedStorage = [];
    const mediaStore = new Map([[mediaId, { id: mediaId, url: storageUrl }]]);

    const mockDb = {
      assetMedia: repo,
      media: {
        findById: async (id) => mediaStore.get(id) || null,
        deleteById: async (id) => {
          mediaStore.delete(id);
          return { id };
        },
      },
      assets: {
        findById: async () => ({ id: wfA, primary_media_id: null }),
        deleteById: async () => {},
        updatePrimaryMedia: async () => {},
      },
    };

    const mockStorage = {
      deleteByUrl: async (url) => {
        deletedStorage.push(url);
      },
    };

    const mockAuth = {
      verifyAssetOwnership: async () => true,
      verifyMediaOwnership: async () => true,
    };

    const service = new AssetMediaService({
      db: mockDb,
      storageService: mockStorage,
      authService: mockAuth,
      mediaUploadService: { discard: async () => ({}) },
    });

    const result = await service.deleteMedia({ assetId: wfA, mediaId, userId });

    assert.equal(result.deleted, true);
    assert.deepEqual(deletedStorage, [storageUrl]);
    assert.equal(mediaStore.has(mediaId), false);
    assert.equal(await repo.countLinksForMedia(mediaId), 0);
  });
});
}

// ─── Source: sharedMediaUnlinkSafeFallbackBoundary.test.js ───
{
describe("Shared-Media Unlink Safe Fallback & Schema Integrity Boundary", () => {
  it("TEST 1: Missing RPC (error 42883) fails closed with SERVICE_UNAVAILABLE and preserves storage", async () => {
    const deletedStorage = [];
    const mediaId = "media-missing-rpc-1";
    const wfId = "wf-missing-rpc-1";
    const userId = "user-1";
    const storageUrl = "https://storage.local/media-missing-rpc-1.png";

    // Mock repository with client returning error code 42883 (undefined_function)
    const mockClient = {
      from: () => ({
        delete: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }),
        select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }),
      }),
      rpc: async (funcName) => {
        if (funcName === "unlink_asset_media_and_reap_orphan") {
          const err = new Error("function public.unlink_asset_media_and_reap_orphan(uuid, uuid, text) does not exist");
          err.code = "42883";
          return { data: null, error: err };
        }
        return { data: null, error: null };
      },
    };

    const repo = new AssetMediaRepository();
    repo.client = () => mockClient;

    const mockDb = {
      assetMedia: repo,
      media: {
        findById: async () => ({ id: mediaId, url: storageUrl }),
        deleteById: async () => {
          throw new Error("deleteById should not be called when RPC fails closed");
        },
      },
      assets: {
        findById: async () => ({ id: wfId, primary_media_id: null }),
        deleteById: async () => {},
        updatePrimaryMedia: async () => {},
      },
    };

    const mockStorage = {
      deleteByUrl: async (url) => {
        deletedStorage.push(url);
      },
    };

    const mockAuth = {
      verifyAssetOwnership: async () => true,
      verifyMediaOwnership: async () => true,
    };

    const service = new AssetMediaService({
      db: mockDb,
      storageService: mockStorage,
      authService: mockAuth,
      mediaUploadService: { discard: async () => ({}) },
    });

    // Calling deleteMedia when atomic RPC is missing must FAIL CLOSED
    await assert.rejects(
      async () => {
        await service.deleteMedia({ assetId: wfId, mediaId, userId });
      },
      (err) => {
        assert.ok(err instanceof CrudServiceError || err.statusCode === 503 || err.code === "RPC_UNAVAILABLE" || err.errorCode === "SERVICE_UNAVAILABLE", `Expected 503/SERVICE_UNAVAILABLE, got: ${err.message}`);
        return true;
      }
    );

    // Physical storage file must NEVER be deleted
    assert.equal(deletedStorage.length, 0, "Storage must NOT be deleted when atomic RPC is unavailable");
  });

  it("TEST 2: Unexpected schema error (e.g. 42703 undefined_column) propagates and does NOT trigger fallback", async () => {
    const deletedStorage = [];
    const mediaId = "media-col-err-1";
    const wfId = "wf-col-err-1";
    const userId = "user-1";
    const storageUrl = "https://storage.local/media-col-err-1.png";

    // Simulate PostgreSQL error 42703 (undefined_column: column "primary_media_id" of relation "assets" does not exist)
    const mockClient = {
      from: () => ({
        delete: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }),
        select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }),
      }),
      rpc: async (funcName) => {
        if (funcName === "unlink_asset_media_and_reap_orphan") {
          const err = new Error('column "primary_media_id" of relation "assets" does not exist');
          err.code = "42703";
          return { data: null, error: err };
        }
        return { data: null, error: null };
      },
    };

    const repo = new AssetMediaRepository();
    repo.client = () => mockClient;

    const mockDb = {
      assetMedia: repo,
      media: {
        findById: async () => ({ id: mediaId, url: storageUrl }),
        deleteById: async () => {},
      },
      assets: {
        findById: async () => ({ id: wfId, primary_media_id: null }),
        deleteById: async () => {},
        updatePrimaryMedia: async () => {},
      },
    };

    const mockStorage = {
      deleteByUrl: async (url) => {
        deletedStorage.push(url);
      },
    };

    const mockAuth = {
      verifyAssetOwnership: async () => true,
      verifyMediaOwnership: async () => true,
    };

    const service = new AssetMediaService({
      db: mockDb,
      storageService: mockStorage,
      authService: mockAuth,
      mediaUploadService: { discard: async () => ({}) },
    });

    // The unexpected schema error must propagate, NOT be swallowed or treated as missing RPC
    await assert.rejects(
      async () => {
        await service.deleteMedia({ assetId: wfId, mediaId, userId });
      },
      (err) => {
        // Must indicate schema/database error, not a successful fallback
        assert.ok(
          err.code === "42703" || err.message?.includes("primary_media_id") || err.statusCode === 500,
          `Expected 42703 error to propagate, got: ${err.message}`
        );
        return true;
      }
    );

    assert.equal(deletedStorage.length, 0, "Storage must not be touched on database schema error");
  });

  it("TEST 3: Fallback sequential unlink does not authorize storage deletion even if count is 0", async () => {
    // If unlinkAndReapOrphan is invoked in a non-atomic environment, it must NEVER report is_orphan: true
    const repo = new AssetMediaRepository();
    // Simulate non-RPC mode where unlinkAndReapOrphan is explicitly invoked
    const mockClient = {
      from: () => ({
        delete: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }),
        select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }),
      }),
      rpc: async () => ({
        data: null,
        error: Object.assign(new Error("RPC unavailable"), { code: "42883" }),
      }),
    };
    repo.client = () => mockClient;

    await assert.rejects(
      async () => {
        await repo.unlinkAndReapOrphan({ assetId: "wf-1", mediaId: "media-1" });
      },
      (err) => {
        assert.ok(
          err.code === "RPC_UNAVAILABLE" || err.statusCode === 503 || err.message?.includes("unavailable"),
          `Expected RPC_UNAVAILABLE rejection, got ${err.message}`
        );
        return true;
      }
    );
  });

  it("TEST 4: AssetMediaRepository.attachVersion coordinates via atomic attach_asset_media RPC with version_number & parent_media_id", async () => {
    const repo = new AssetMediaRepository();
    let rpcCalledWith = null;

    const mockClient = {
      from: () => ({
        select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }),
      }),
      rpc: async (name, params) => {
        if (name === "attach_asset_media") {
          rpcCalledWith = params;
          return {
            data: {
              id: "link-1",
              asset_id: params.p_asset_id,
              media_id: params.p_media_id,
              version_number: 2,
              parent_media_id: params.p_parent_media_id,
              role: params.p_role,
              is_primary: params.p_set_primary,
              is_existing: false,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      },
    };
    repo.client = () => mockClient;

    const result = await repo.attachVersion({
      assetId: "asset-ref-1",
      mediaId: "media-v2",
      role: "edit",
      parentMediaId: "media-v1",
      setPrimary: true,
      metadata: { edit_type: "relight" },
    });

    assert.ok(rpcCalledWith, "RPC attach_asset_media must be invoked");
    assert.equal(rpcCalledWith.p_asset_id, "asset-ref-1");
    assert.equal(rpcCalledWith.p_media_id, "media-v2");
    assert.equal(rpcCalledWith.p_role, "edit");
    assert.equal(rpcCalledWith.p_parent_media_id, "media-v1");
    assert.equal(rpcCalledWith.p_set_primary, true);
    assert.deepEqual(rpcCalledWith.p_metadata, { edit_type: "relight" });
    assert.equal(result.asset_id, "asset-ref-1");
    assert.equal(result.workflow_id, "asset-ref-1");
    assert.equal(result.version_number, 2);
    assert.equal(result.parent_media_id, "media-v1");
    assert.equal(result.is_primary, true);
  });

  it("TEST 5: attachVersion increments version_number sequentially, swaps primary, and findVersionsByAsset returns ordered chain", async () => {
    AssetMediaRepository.enableTestMemoryFallback();
    AssetMediaRepository.clearMemory();
    const repo = new AssetMediaRepository();

    const assetId = "asset-version-chain";
    const v1 = await repo.attachVersion({
      assetId,
      mediaId: "media-v1",
      role: "original",
      setPrimary: true,
    });
    const v2 = await repo.attachVersion({
      assetId,
      mediaId: "media-v2",
      role: "edit",
      parentMediaId: "media-v1",
      setPrimary: true,
    });
    const v3 = await repo.attachVersion({
      assetId,
      mediaId: "media-v3",
      role: "edit",
      parentMediaId: "media-v2",
      setPrimary: false,
    });

    assert.equal(v1.version_number, 1);
    assert.equal(v2.version_number, 2);
    assert.equal(v2.parent_media_id, "media-v1");
    assert.equal(v3.version_number, 3);
    assert.equal(v3.parent_media_id, "media-v2");
    assert.equal(v3.is_primary, false);

    const versions = await repo.findVersionsByAsset(assetId);
    assert.deepEqual(versions.map((v) => v.media_id), ["media-v1", "media-v2", "media-v3"]);
    assert.deepEqual(versions.map((v) => v.version_number), [1, 2, 3]);
    assert.equal(versions[0].is_primary, false);
    assert.equal(versions[1].is_primary, true);
    assert.equal(versions[2].is_primary, false);
  });
});
}

// ─── Source: sharedMediaLifecycleRegression.test.js ───
{
/**
 * Regression test: shared-media lifecycle correctness
 *
 * Requirements:
 * 1. Remove association first; delete media asset ONLY when zero associations remain anywhere.
 * 2. Delete only the specific workflow_media association identified by both workflow_id and media_id.
 *    Never globally unlink every relation matching only media_id.
 * 3. One media linked to workflows A and B; unlinking it from A leaves B and the binary intact.
 * 4. Unlinking the last remaining association deletes the media row and binary.
 * 5. Primary-media behavior:
 *    - Removing a non-primary association must not change another workflow's primary.
 *    - Removing the primary association must not auto-promote another image.
 *    - Removing a primary from A does not affect B's primary state.
 * 6. Database errors must propagate explicitly without swallowing failures or deleting media prematurely.
 * 7. Unauthorized / cross-tenant / missing entity removal returns 404.
 */

describe("Shared-Media Lifecycle Regression & Hardening", () => {

    beforeEach(() => {
        AssetMediaRepository.enableTestMemoryFallback();
        AssetMediaRepository.clearMemory();
    });

    afterEach(() => {
        AssetMediaRepository.clearMemory();
        AssetMediaRepository.disableTestMemoryFallback();
    });

    // ─── Real AssetMediaRepository Integration ───────────────────────────────

    it("Real ElementMediaRepository: Media linked to elements A and B; unlinking from A leaves B and storage intact until last link removed", async () => {
        ElementMediaRepository.enableTestMemoryFallback();
        ElementMediaRepository.clearMemory();
        try {
            const repo = new ElementMediaRepository();
            const storageDeletes = [];

            const mediaId = "11111111-2222-3333-4444-555555555555";
            const elemA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
            const elemB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

            await repo.attachMedia({ elementId: elemA, mediaId, autoCover: true });
            await repo.attachMedia({ elementId: elemB, mediaId, autoCover: false });

            assert.equal(await repo.countLinksForMedia(mediaId), 2);
            assert.equal((await repo.getCoverMedia(elemA))?.media_id, mediaId);

            // Wrap unlinkAndReapOrphan so memory mode reports storage_url when orphaned (matching T1 Postgres RPC)
            const origUnlink = repo.unlinkAndReapOrphan.bind(repo);
            repo.unlinkAndReapOrphan = async (eId, mId) => {
                const res = await origUnlink(eId, mId);
                return { ...res, storage_url: res.is_orphan ? `https://storage.cdn/${mId}.png` : null };
            };

            const mockDb = {
                elements: {
                    resolveRecord: async (id) => ({ id, workflow_id: null, user_id: "user-1" }),
                    update: async () => ({}),
                },
                media: {
                    findById: async (id) => ({ id, url: `https://storage.cdn/${id}.png` }),
                },
                elementMedia: repo,
            };

            const elementMediaService = new ElementMediaService({
                db: mockDb,
                storageService: { deleteByUrl: async (url) => { storageDeletes.push(url); } },
                mediaUploadService: { upload: async () => ({ files: [], uploaded: [] }), discard: async () => ({}) },
                assertOwns: async () => true,
            });

            const result = await elementMediaService.removeReferenceMedia({ elementId: elemA, mediaId, userId: "user-1" });
            assert.equal(result.ok, true);
            assert.equal((await repo.findByElement(elemA)).length, 0);
            assert.equal(await repo.getCoverMedia(elemA), null);
            assert.equal((await repo.findByElement(elemB)).length, 1);
            assert.equal(await repo.countLinksForMedia(mediaId), 1);
            assert.deepEqual(storageDeletes, [], "Storage file must remain intact while linked to element B");

            const result2 = await elementMediaService.removeReferenceMedia({ elementId: elemB, mediaId, userId: "user-1" });
            assert.equal(result2.ok, true);
            assert.equal(await repo.countLinksForMedia(mediaId), 0);
            assert.deepEqual(storageDeletes, [`https://storage.cdn/${mediaId}.png`], "Storage file must be deleted when count is 0");
        } finally {
            ElementMediaRepository.disableTestMemoryFallback();
        }
    });

    it("Real ElementMediaRepository: Removing cover from element A preserves element B cover state", async () => {
        ElementMediaRepository.enableTestMemoryFallback();
        ElementMediaRepository.clearMemory();
        try {
            const repo = new ElementMediaRepository();
            const mediaA = "11111111-0000-0000-0000-000000000001";
            const mediaB = "22222222-0000-0000-0000-000000000002";
            const elemA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
            const elemB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

            await repo.attachMedia({ elementId: elemA, mediaId: mediaA, autoCover: true });
            await repo.attachMedia({ elementId: elemB, mediaId: mediaB, autoCover: true });

            const mockDb = {
                elements: {
                    resolveRecord: async (id) => ({ id, workflow_id: null, user_id: "user-1" }),
                    update: async () => ({}),
                },
                media: {
                    findById: async (id) => ({ id, url: `https://storage.cdn/${id}.png` }),
                },
                elementMedia: repo,
            };

            const elementMediaService = new ElementMediaService({
                db: mockDb,
                storageService: { deleteByUrl: async () => {} },
                mediaUploadService: { upload: async () => ({ files: [], uploaded: [] }), discard: async () => ({}) },
                assertOwns: async () => true,
            });

            await elementMediaService.removeReferenceMedia({ elementId: elemA, mediaId: mediaA, userId: "user-1" });

            assert.equal(await repo.getCoverMedia(elemA), null);
            const coverB = await repo.getCoverMedia(elemB);
            assert.equal(coverB?.media_id, mediaB, "Element B cover must not be modified when unlinking from element A");
        } finally {
            ElementMediaRepository.disableTestMemoryFallback();
        }
    });

    // ─── CharacterMediaService Primary Preservation ───────────────────────────

    it("CharacterMediaService.removeDetailMedia: unlinks detail media via character_media RPC and keeps primary untouched", async () => {
        const unlinkCalls = [];
        const service = new CharacterMediaService({
            mediaUploadService: { upload: async () => ({}) },
            assertOwns: async () => ({ id: "char-1", user_id: "u1" }),
            db: {
                characters: { findByCharacterId: async (id) => ({ id, user_id: "u1" }) },
                media: { findById: async (id) => ({ id, url: "https://cdn/img.png", role: "detail" }) },
                characterMedia: {
                    findByMedia: async () => [{ character_id: "char-1", media_id: "m-detail", role: "detail" }],
                    unlinkAndReapOrphan: async (charId, mediaId, role) => {
                        unlinkCalls.push({ charId, mediaId, role });
                        return { unlinked: true, is_orphan: true, storage_url: "https://cdn/img.png", was_primary: false };
                    },
                },
            },
            storageService: { deleteByUrl: async () => {} },
        });

        await service.removeDetailMedia({ characterId: "char-1", mediaId: "m-detail", userId: "u1" });
        assert.deepEqual(unlinkCalls, [{ charId: "char-1", mediaId: "m-detail", role: "detail" }]);
    });

    it("CharacterMediaService.removeDetailMedia: rejects removing non-detail (sheet) media with 400", async () => {
        const service = new CharacterMediaService({
            mediaUploadService: { upload: async () => ({}) },
            assertOwns: async () => ({ id: "char-1", user_id: "u1" }),
            db: {
                characters: { findByCharacterId: async (id) => ({ id, user_id: "u1" }) },
                media: { findById: async (id) => ({ id, url: "https://cdn/sheet.png" }) },
                characterMedia: {
                    findByMedia: async () => [{ character_id: "char-1", media_id: "m-sheet", role: "sheet" }],
                },
            },
            storageService: { deleteByUrl: async () => {} },
        });

        await assert.rejects(
            () => service.removeDetailMedia({ characterId: "char-1", mediaId: "m-sheet", userId: "u1" }),
            (err) => err.statusCode === 400 && err.errorCode === "INVALID_OPERATION"
        );
    });

    // ─── Database Error Handling & No Swallowing ──────────────────────────────

    it("ElementMediaService.removeReferenceMedia: DB error in unlink propagates and does NOT delete storage", async () => {
        let storageDeleted = false;

        const service = new ElementMediaService({
            mediaUploadService: { upload: async () => ({ files: [], uploaded: [] }), discard: async () => ({}) },
            assertOwns: async () => ({ id: "elem-1", user_id: "u1" }),
            db: {
                elements: { resolveRecord: async () => ({ id: "elem-1", workflow_id: null, user_id: "u1" }) },
                media: { findById: async () => ({ id: "m-1", url: "https://cdn/1.png" }) },
                elementMedia: {
                    unlinkAndReapOrphan: async () => {
                        throw new Error("PostgreSQL connection terminated unexpectedly");
                    },
                },
            },
            storageService: { deleteByUrl: async () => { storageDeleted = true; } },
        });

        await assert.rejects(
            () => service.removeReferenceMedia({ elementId: "elem-1", mediaId: "m-1", userId: "u1" }),
            (err) => err.message.includes("PostgreSQL connection terminated"),
            "Database error in unlink must propagate to caller"
        );

        assert.equal(storageDeleted, false, "Storage must NOT be deleted if unlink throws");
    });

    it("ElementMediaService.removeReferenceMedia: DB error in unlinkAndReapOrphan propagates and does NOT delete storage", async () => {
        let storageDeleted = false;

        const service = new ElementMediaService({
            mediaUploadService: { upload: async () => ({ files: [], uploaded: [] }), discard: async () => ({}) },
            assertOwns: async () => ({ id: "elem-1", user_id: "u1" }),
            db: {
                elements: { resolveRecord: async () => ({ id: "elem-1", workflow_id: null, user_id: "u1" }) },
                media: { findById: async () => ({ id: "m-1", url: "https://cdn/1.png" }) },
                elementMedia: {
                    unlinkAndReapOrphan: async () => {
                        throw new Error("Database timeout executing unlink_element_media_and_reap_orphan");
                    },
                },
            },
            storageService: { deleteByUrl: async () => { storageDeleted = true; } },
        });

        await assert.rejects(
            () => service.removeReferenceMedia({ elementId: "elem-1", mediaId: "m-1", userId: "u1" }),
            (err) => err.message.includes("Database timeout executing unlink_element_media_and_reap_orphan"),
            "Database error in unlinkAndReapOrphan must propagate to caller"
        );

        assert.equal(storageDeleted, false, "Storage must NOT be deleted if unlink fails");
    });

    // ─── Scope & Tenant Isolation ─────────────────────────────────────────────

    it("ElementMediaService.removeReferenceMedia: returns 404 when element not found", async () => {
        let unlinkCalled = false;

        const service = new ElementMediaService({
            mediaUploadService: { upload: async () => ({ files: [], uploaded: [] }), discard: async () => ({}) },
            assertOwns: async () => true,
            storageService: {},
            db: {
                elements: { resolveRecord: async () => null },
                elementMedia: { unlinkAndReapOrphan: async () => { unlinkCalled = true; } },
            },
        });

        await assert.rejects(
            () => service.removeReferenceMedia({ elementId: "nonexistent-elem", mediaId: "m-1", userId: "u1" }),
            (err) => {
                assert.equal(err.statusCode, 404);
                assert.equal(err.errorCode, "NOT_FOUND");
                return true;
            }
        );

        assert.equal(unlinkCalled, false, "Must NEVER call unlink when element is not found");
    });

    // ─── AssetMediaService.deleteMedia Shared Lifecycle ──────────────────────

    it("AssetMediaService.deleteMedia: when assetId provided for shared media, unlinks ONLY from that asset and preserves media and storage", async () => {
        const repo = new AssetMediaRepository();
        const mediaId = "11111111-2222-3333-4444-555555555555";
        const wfA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        const wfB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

        // Link media to wfA and wfB
        await repo.linkMedia({ assetId: wfA, mediaId, role: "detail", is_primary: false });
        await repo.linkMedia({ assetId: wfB, mediaId, role: "detail", is_primary: true });

        assert.equal(await repo.countLinksForMedia(mediaId), 2);

        const deletedMediaIds = [];
        const deletedStorageUrls = [];

        const mockDb = {
            media: {
                findById: async (id) => ({ id, url: `https://storage.cdn/${id}.png` }),
                deleteById: async (id) => { deletedMediaIds.push(id); return true; },
            },
            assets: {
                findById: async (wid) => ({ id: wid, user_id: "user-1" }),
            },
            assetMedia: repo,
        };

        const storageService = {
            deleteByUrl: async (url) => { deletedStorageUrls.push(url); },
        };
        const authService = {
            verifyMediaOwnership: async () => true,
            verifyAssetOwnership: async () => true,
        };

        const service = new AssetMediaService({ db: mockDb, storageService, authService, mediaUploadService: { discard: async () => ({}) } });

        const result = await service.deleteMedia({
            mediaId,
            assetId: wfA,
            userId: "user-1",
        });

        // Relation to wfA unlinked
        assert.equal(await repo.isMediaLinkedToAsset({ assetId: wfA, mediaId }), false);

        // Relation to wfB STILL INTACT
        assert.equal(await repo.isMediaLinkedToAsset({ assetId: wfB, mediaId }), true);
        assert.equal(await repo.countLinksForMedia(mediaId), 1);

        // Media row and storage MUST NOT be deleted
        assert.deepEqual(deletedMediaIds, [], "Media row must remain intact while linked to asset B");
        assert.deepEqual(deletedStorageUrls, [], "Storage must remain intact while linked to asset B");
        assert.equal(result.deleted, false, "result.deleted should be false when media is preserved");
    });

    // ─── assertOwns('element') Hardening ─────────────────────────────────────

    it("assertOwns('element'): resolves ownership via element.project_id (zero workflow fallback)", async () => {
        const mockDb = {
            elements: {
                resolveRecord: async (id) => (id === "elem-123" ? { id: "elem-123", project_id: "proj-123", workflow_id: null } : null),
            },
            projects: {
                findByUser: async (userId, projectId) => (userId === "owner-user" && projectId === "proj-123" ? [{ id: "proj-123", user_id: "owner-user" }] : []),
            },
        };

        setDb(mockDb);
        try {
            const resource = await assertOwns("element", "elem-123", "owner-user");
            assert.equal(resource.id, "elem-123");
        } finally {
            setDb(null);
        }
    });
});
}

// ─── Source: unifiedSharedMediaProtocolBoundary.test.js ───
{
/**
 * Boundary Tests: Unified Shared-Media Protocol & Atomic Orphan Reaping
 *
 * Verifies that ALL orphan-reaping paths (AssetMediaService.releaseAssetMedia,
 * ElementMediaService.removeReferenceMedia, CharacterMediaService.removeDetailMedia)
 * route through the atomic `unlinkAndReapOrphan` protocol, and that Character
 * existing-media attachment paths participate in atomic attach without element quota.
 *
 * NOTE: These tests verify JS control flow and repository contract semantics hermetically.
 * Real PostgreSQL multi-connection lock ordering is labeled UNVERIFIED at runtime.
 */


describe("Unified Shared-Media Orphan Reaping & Attach Protocol", () => {

  it("ORPHAN-1: AssetMediaService.releaseAssetMedia calls unlinkAndReapOrphan per media and preserves shared storage", async () => {
    const unlinkedCalls = [];
    const deletedStorage = [];

    const mockDb = {
      media: {},
      assetMedia: {
        findByAsset: async (assetId) => [
          { id: "m-exclusive", media_id: "m-exclusive", asset_id: assetId, url: "https://storage.local/exclusive.png" },
          { id: "m-shared", media_id: "m-shared", asset_id: assetId, url: "https://storage.local/shared.png" },
        ],
        unlinkAndReapOrphan: async ({ assetId, workflowId, mediaId }) => {
          unlinkedCalls.push({ assetId: assetId || workflowId, mediaId });
          if (mediaId === "m-exclusive") {
            return { unlinked: true, is_orphan: true, storage_url: "https://storage.local/exclusive.png", remaining_links: 0 };
          }
          // m-shared is still linked to another asset
          return { unlinked: true, is_orphan: false, storage_url: null, remaining_links: 1 };
        },
        unlinkByAsset: async () => {},
        findByMedia: async () => [],
      },
      assets: {
        updatePrimaryMedia: async () => {},
      },
    };

    const mockStorage = {
      deleteByUrl: async (url) => {
        deletedStorage.push(url);
      },
    };

    const service = new AssetMediaService({
      db: mockDb,
      storageService: mockStorage,
      authService: { verifyAssetOwnership: async () => true },
      mediaUploadService: { discard: async () => ({}) },
    });

    const res = await service.releaseAssetMedia({ assetId: "wf-1" });

    assert.equal(unlinkedCalls.length, 2, "Must call unlinkAndReapOrphan for each linked media item");
    assert.ok(unlinkedCalls.some((c) => c.mediaId === "m-exclusive"));
    assert.ok(unlinkedCalls.some((c) => c.mediaId === "m-shared"));
    assert.deepEqual(res.deletedOrphanIds, ["m-exclusive"], "Only true orphan must be reaped");
    assert.deepEqual(deletedStorage, ["https://storage.local/exclusive.png"], "Shared storage must NOT be deleted");
  });

  it("ORPHAN-2: ElementMediaService.removeReferenceMedia uses elementMedia.unlinkAndReapOrphan and preserves shared storage", async () => {
    let unlinkReapCalled = null;
    const deletedStorage = [];

    const mockDb = {
      elements: {
        resolveRecord: async () => ({ id: "elem-1", workflow_id: null, user_id: "user-1" }),
      },
      elementMedia: {
        unlinkAndReapOrphan: async (elementId, mediaId, role) => {
          unlinkReapCalled = { elementId, mediaId, role };
          return { unlinked: true, is_orphan: false, storage_url: null, remaining_links: 1 };
        },
      },
      media: {
        findById: async () => ({ id: "media-shared-elem", url: "https://storage.local/elem-shared.png" }),
      },
    };

    const service = new ElementMediaService({
      db: mockDb,
      storageService: { deleteByUrl: async (url) => { deletedStorage.push(url); } },
      mediaUploadService: { upload: async () => ({ files: [] }), discard: async () => ({}) },
      assertOwns: async () => ({ id: "elem-1", user_id: "user-1" }),
    });

    const res = await service.removeReferenceMedia({
      elementId: "elem-1",
      mediaId: "media-shared-elem",
      userId: "user-1",
    });

    assert.ok(unlinkReapCalled, "unlinkAndReapOrphan must be invoked");
    assert.equal(unlinkReapCalled.elementId, "elem-1");
    assert.equal(unlinkReapCalled.mediaId, "media-shared-elem");
    assert.equal(deletedStorage.length, 0, "Storage must NOT be deleted for shared asset");
    assert.equal(res.ok, true);
  });

  it("ORPHAN-3: CharacterMediaService.removeDetailMedia uses characterMedia.unlinkAndReapOrphan and deletes storage only on true orphan", async () => {
    let unlinkReapCalled = null;
    const deletedStorage = [];

    const mockDb = {
      characters: {
        findByCharacterId: async () => ({ id: "char-1", user_id: "user-1" }),
      },
      characterMedia: {
        findByMedia: async () => [{ character_id: "char-1", media_id: "m-char-1", role: "detail" }],
        unlinkAndReapOrphan: async (characterId, mediaId, role) => {
          unlinkReapCalled = { characterId, mediaId, role };
          return { unlinked: true, is_orphan: true, storage_url: "https://storage.local/char-detail.png", remaining_links: 0 };
        },
      },
      media: {
        findById: async () => ({ id: "m-char-1", role: "detail", url: "https://storage.local/char-detail.png" }),
      },
    };

    const service = new CharacterMediaService({
      db: mockDb,
      storageService: { deleteByUrl: async (url) => { deletedStorage.push(url); } },
      mediaUploadService: { upload: async () => ({}), discard: async () => ({}) },
      assertOwns: async () => ({ id: "char-1", user_id: "user-1" }),
    });

    const res = await service.removeDetailMedia({
      characterId: "char-1",
      mediaId: "m-char-1",
      userId: "user-1",
    });

    assert.ok(unlinkReapCalled, "unlinkAndReapOrphan must be invoked");
    assert.equal(unlinkReapCalled.characterId, "char-1");
    assert.equal(unlinkReapCalled.mediaId, "m-char-1");
    assert.equal(unlinkReapCalled.role, "detail");
    assert.deepEqual(deletedStorage, ["https://storage.local/char-detail.png"], "Storage must be deleted for true orphan");
    assert.equal(res.ok, true);
  });

  it("ATTACH-GENERIC-1: Character existing-media attach uses characterMedia.attachMedia with CHARACTER_MAX_DETAIL_MEDIA quota", async () => {
    let attachCalled = null;

    const mockDb = {
      characters: {
        findByCharacterId: async () => ({ id: "char-attach", project_id: "p-1", user_id: "u-1" }),
      },
      characterMedia: {
        findByCharacter: async () => [],
        attachMedia: async (params) => {
          attachCalled = params;
          return { character_id: params.characterId, media_id: params.mediaId, role: params.role, is_primary: false, is_existing: false };
        },
      },
      media: {
        findById: async () => ({ id: "m-source-1", project_id: "p-1", url: "https://storage.local/m1.png", step_id: "upload" }),
      },
    };

    const service = new CharacterMediaService({
      db: mockDb,
      storageService: {},
      mediaUploadService: { upload: async () => ({}) },
      assertOwns: async (type) => (type === "character" ? { id: "char-attach", project_id: "p-1", user_id: "u-1" } : { id: "m-source-1" }),
    });

    const res = await service.uploadDetailMedia({
      characterId: "char-attach",
      mediaId: "m-source-1",
      userId: "u-1",
      projectId: "p-1",
    });

    assert.ok(attachCalled, "characterMedia.attachMedia must be invoked for existing media");
    assert.equal(attachCalled.characterId, "char-attach");
    assert.equal(attachCalled.mediaId, "m-source-1");
    assert.equal(attachCalled.role, "detail");
    assert.equal(attachCalled.maxAllowed, 5, "Character attach must pass CHARACTER_MAX_DETAIL_MEDIA quota");
    assert.equal(res.ok, true);
  });

  it("ATTACH-GENERIC-2: AssetMediaRepository.attachMedia supports null quota in memory mode", async () => {
    AssetMediaRepository.enableTestMemoryFallback();
    AssetMediaRepository.clearMemory();
    const repo = new AssetMediaRepository();

    // Attach 10 items with maxAllowed = null (unlimited)
    for (let i = 1; i <= 10; i++) {
      const res = await repo.attachMedia({
        assetId: "wf-unlimited",
        mediaId: `media-unlimited-${i}`,
        role: "detail",
        maxAllowed: null,
      });
      assert.ok(res, `Item ${i} should be attached`);
    }

    // Must have 10 relations
    const count = await repo.countLinksForMedia("media-unlimited-10");
    assert.equal(count, 1);
  });

  it("ATTACH-IDEMPOTENT-1: Repeated attachment preserves primary state, version_number, and does not duplicate", async () => {
    AssetMediaRepository.enableTestMemoryFallback();
    AssetMediaRepository.clearMemory();
    const repo = new AssetMediaRepository();

    // Attach item 1 (becomes primary, version 1)
    const attach1 = await repo.attachVersion({
      assetId: "wf-idempotent",
      mediaId: "media-1",
      role: "original",
      setPrimary: true,
    });
    assert.equal(attach1.is_primary, true);
    assert.equal(attach1.version_number, 1);
    assert.equal(attach1.is_existing, false);

    // Attach item 2 (non-primary, version 2)
    const attach2 = await repo.attachVersion({
      assetId: "wf-idempotent",
      mediaId: "media-2",
      role: "edit",
      parentMediaId: "media-1",
      setPrimary: false,
    });
    assert.equal(attach2.is_primary, false);
    assert.equal(attach2.version_number, 2);
    assert.equal(attach2.is_existing, false);

    // Re-attach item 1 (idempotent: must keep is_primary=true, version_number=1, not create duplicates)
    const reattach1 = await repo.attachVersion({
      assetId: "wf-idempotent",
      mediaId: "media-1",
      role: "original",
      setPrimary: false,
    });
    assert.equal(reattach1.is_primary, true, "Existing primary must NOT be unpinned on re-attach");
    assert.equal(reattach1.version_number, 1, "version_number must remain 1 on idempotent re-attach");
    assert.equal(reattach1.is_existing, true);

    // Re-attach item 2 (idempotent: must keep is_primary=false, version_number=2)
    const reattach2 = await repo.attachVersion({
      assetId: "wf-idempotent",
      mediaId: "media-2",
      role: "edit",
      setPrimary: true,
    });
    assert.equal(reattach2.is_primary, false, "Existing non-primary must remain false on idempotent re-attach");
    assert.equal(reattach2.version_number, 2, "version_number must remain 2");
    assert.equal(reattach2.is_existing, true);

    // Verify row count in memory
    const links = await repo.findVersionsByAsset("wf-idempotent");
    assert.equal(links.length, 2, "Must not create duplicate rows in repository");
  });

  it("ATTACH-AUTOPRIMARY-1: AssetMediaRepository in-memory double sets is_primary=false when autoPrimary=false on primary-less asset", async () => {
    AssetMediaRepository.enableTestMemoryFallback();
    AssetMediaRepository.clearMemory();
    const repo = new AssetMediaRepository();

    const res = await repo.attachReferenceMedia({
      assetId: "wf-autoprimary-false",
      mediaId: "media-noprimary",
      role: "detail",
      maxAllowed: 6,
      autoPrimary: false,
    });

    assert.equal(res.is_primary, false, "Must not set is_primary when autoPrimary is false");
    const links = await repo.findByAsset("wf-autoprimary-false");
    assert.equal(links.length, 1);
    assert.equal(links[0].is_primary, false);
  });
});
}

// ─── Source: attachReferenceMediaFailClosedBoundary.test.js ───
{
/**
 * Boundary tests: attachReferenceMedia must fail-closed when the atomic
 * attach RPC is unavailable.  A silent linkMedia() fallback would bypass
 * the FOR KEY SHARE lock and allow attach-vs-unlink races.
 *
 * NOTE: These tests exercise JS control-flow only.  PostgreSQL locking
 * behaviour (FOR KEY SHARE vs FOR UPDATE compatibility) is NOT proven here
 * and MUST be verified against a real PostgreSQL instance.
 */


// ─── helpers ──────────────────────────────────────────────────────────────────

function makeMissingRpcClient(funcName) {
    return {
        from: () => ({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }),
        rpc: async (name) => {
            if (name === funcName) {
                const err = new Error(`function public.${funcName}() does not exist`);
                err.code = "42883";
                return { data: null, error: err };
            }
            return { data: null, error: null };
        },
    };
}

function makePostgrestMissingFunctionClient(funcName) {
    return {
        from: () => ({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }),
        rpc: async (name) => {
            if (name === funcName) {
                // PostgREST PGRST202 style message (no SQLSTATE)
                const err = new Error(`Could not find the function public.${funcName}(uuid, uuid, text, int4) in the schema cache`);
                err.code = null;
                return { data: null, error: err };
            }
            return { data: null, error: null };
        },
    };
}

function makeUnrelatedSchemaErrorClient(funcName) {
    return {
        from: () => ({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }),
        rpc: async (name) => {
            if (name === funcName) {
                const err = new Error('column "nonexistent_col" of relation "workflow_media" does not exist');
                err.code = "42703"; // undefined_column — must NOT be treated as missing function
                return { data: null, error: err };
            }
            return { data: null, error: null };
        },
    };
}

function repoWithClient(client) {
    const repo = new AssetMediaRepository();
    repo.client = () => client;
    return repo;
}

// ─── tests ────────────────────────────────────────────────────────────────────

describe("attachReferenceMedia — fail-closed when RPC unavailable", () => {
    beforeEach(() => {
        AssetMediaRepository.disableTestMemoryFallback();
    });

    afterEach(() => {
        AssetMediaRepository.disableTestMemoryFallback();
    });

    it("ATTACH-FC-1: PostgreSQL 42883 must throw ATTACH_RPC_UNAVAILABLE, never call linkMedia", async () => {
        const linkMediaCalled = [];
        const repo = repoWithClient(makeMissingRpcClient("attach_asset_media"));
        // Spy: if linkMedia is called, capture it
        const origLink = repo.linkMedia.bind(repo);
        repo.linkMedia = async (...args) => {
            linkMediaCalled.push(args);
            return origLink(...args);
        };

        await assert.rejects(
            () => repo.attachReferenceMedia({ workflowId: "wf-1", mediaId: "m-1" }),
            (err) => {
                assert.ok(
                    err.code === "ATTACH_RPC_UNAVAILABLE" || err.statusCode === 503,
                    `Expected ATTACH_RPC_UNAVAILABLE/503, got code=${err.code} msg=${err.message}`
                );
                return true;
            }
        );
        assert.equal(linkMediaCalled.length, 0, "linkMedia must NOT be called as fallback");
    });

    it("ATTACH-FC-2: PostgREST PGRST202 message must throw ATTACH_RPC_UNAVAILABLE, never call linkMedia", async () => {
        const linkMediaCalled = [];
        const repo = repoWithClient(makePostgrestMissingFunctionClient("attach_asset_media"));
        const origLink = repo.linkMedia.bind(repo);
        repo.linkMedia = async (...args) => {
            linkMediaCalled.push(args);
            return origLink(...args);
        };

        await assert.rejects(
            () => repo.attachReferenceMedia({ workflowId: "wf-2", mediaId: "m-2" }),
            (err) => {
                assert.ok(
                    err.code === "ATTACH_RPC_UNAVAILABLE" || err.statusCode === 503,
                    `Expected ATTACH_RPC_UNAVAILABLE/503, got code=${err.code} msg=${err.message}`
                );
                return true;
            }
        );
        assert.equal(linkMediaCalled.length, 0, "linkMedia must NOT be called as fallback");
    });

    it("ATTACH-FC-3: client.rpc is absent (no rpc function) must throw ATTACH_RPC_UNAVAILABLE", async () => {
        const client = {
            from: () => ({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }),
            // rpc deliberately omitted
        };
        const repo = repoWithClient(client);

        await assert.rejects(
            () => repo.attachReferenceMedia({ workflowId: "wf-3", mediaId: "m-3" }),
            (err) => {
                assert.ok(
                    err.code === "ATTACH_RPC_UNAVAILABLE" || err.statusCode === 503,
                    `Expected ATTACH_RPC_UNAVAILABLE/503, got code=${err.code} msg=${err.message}`
                );
                return true;
            }
        );
    });

    it("ATTACH-FC-4: unrelated schema error (42703) must propagate, not be treated as missing RPC", async () => {
        const repo = repoWithClient(makeUnrelatedSchemaErrorClient("attach_asset_media"));

        await assert.rejects(
            () => repo.attachReferenceMedia({ workflowId: "wf-4", mediaId: "m-4" }),
            (err) => {
                assert.equal(err.code, "42703", `Expected 42703 to propagate, got ${err.code}: ${err.message}`);
                return true;
            }
        );
    });

    it("ATTACH-FC-5: successful RPC response returns data without calling linkMedia", async () => {
        const linkMediaCalled = [];
        const successClient = {
            from: () => ({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) }),
            rpc: async (name, params) => {
                if (name === "attach_asset_media") {
                    return {
                        data: {
                            id: "link-5",
                            asset_id: params.p_asset_id,
                            media_id: params.p_media_id,
                            version_number: 1,
                            parent_media_id: params.p_parent_media_id,
                            role: params.p_role,
                            is_primary: true,
                            is_existing: false,
                        },
                        error: null,
                    };
                }
                return { data: null, error: null };
            },
        };
        const repo = repoWithClient(successClient);
        const origLink = repo.linkMedia.bind(repo);
        repo.linkMedia = async (...args) => {
            linkMediaCalled.push(args);
            return origLink(...args);
        };

        const result = await repo.attachReferenceMedia({ workflowId: "wf-5", mediaId: "m-5", role: "output" });
        assert.ok(result, "Should return RPC result");
        assert.equal(result.asset_id, "wf-5");
        assert.equal(result.workflow_id, "wf-5");
        assert.equal(linkMediaCalled.length, 0, "linkMedia must NOT be called on RPC success");
    });
});

describe("ElementMediaService.addReferenceMedia — uses elementMedia.attachMedia for existing-media attach", () => {
    it("ATTACH-WIRE-1: attach-existing path calls elementMedia.attachMedia and never creates duplicate media", async () => {
        const { ElementMediaService } = await import("#media/tools");

        const attachCalled = [];
        const mediaId = "existing-media-1";
        const elementId = "00000000-0000-0000-0000-000000000099";

        const mockElementMedia = {
            findByElement: async () => [],
            attachMedia: async (params) => {
                attachCalled.push(params);
                return { element_id: elementId, media_id: mediaId, role: "detail", is_primary: true, is_existing: false };
            },
        };

        const mockDb = {
            elements: {
                resolveRecord: async () => ({ id: elementId, workflow_id: null, project_id: "proj-1", user_id: "user-1" }),
                update: async () => ({}),
            },
            elementMedia: mockElementMedia,
            media: {
                findById: async () => ({ id: mediaId, project_id: "proj-1", url: "https://storage.local/m.png", step_id: "upload" }),
                createMedia: async () => { throw new Error("createMedia must not be called for existing mediaId attach"); },
            },
        };

        const service = new ElementMediaService({
            db: mockDb,
            storageService: {},
            mediaUploadService: { upload: async () => ({ files: [], uploaded: [] }), discard: async () => ({}) },
            assertOwns: async () => true,
        });

        await service.addReferenceMedia({ elementId, mediaId, userId: "user-1", projectId: "proj-1" });

        assert.equal(attachCalled.length, 1, "elementMedia.attachMedia must be called for existing-media attach");
        assert.equal(attachCalled[0].mediaId, mediaId);
        assert.equal(attachCalled[0].elementId, elementId);
    });

    it("ATTACH-WIRE-2: attach-existing path with RPC unavailable fails closed with 503", async () => {
        const { ElementMediaService } = await import("#media/tools");

        const mediaId = "existing-media-2";
        const elementId = "00000000-0000-0000-0000-000000000098";

        const mockDb = {
            elements: {
                resolveRecord: async () => ({ id: elementId, workflow_id: null, project_id: "proj-1", user_id: "user-1" }),
            },
            elementMedia: {
                findByElement: async () => [],
                attachMedia: async () => {
                    const err = new Error("Atomic attach RPC unavailable");
                    err.code = "ATTACH_RPC_UNAVAILABLE";
                    err.statusCode = 503;
                    throw err;
                },
            },
            media: { findById: async () => ({ id: mediaId, project_id: "proj-1", url: "https://storage.local/m.png", step_id: "upload" }) },
        };

        const service = new ElementMediaService({
            db: mockDb,
            storageService: {},
            mediaUploadService: { upload: async () => ({ files: [], uploaded: [] }), discard: async () => ({}) },
            assertOwns: async () => true,
        });

        await assert.rejects(
            () => service.addReferenceMedia({ elementId, mediaId, userId: "user-1", projectId: "proj-1" }),
            (err) => {
                assert.ok(
                    err.statusCode === 503 || err.code === "ATTACH_RPC_UNAVAILABLE" || err.errorCode === "SERVICE_UNAVAILABLE",
                    `Expected 503/ATTACH_RPC_UNAVAILABLE, got ${err.code}: ${err.message}`
                );
                return true;
            }
        );
    });
});
}

describe("AssetMediaRepository.linkMedia — preserves existing is_primary & metadata when is_primary is omitted", () => {
    it("in memory mode: calling linkMedia without is_primary/isPrimary preserves existing is_primary: true and metadata", async () => {
        AssetMediaRepository.enableTestMemoryFallback();
        const repo = new AssetMediaRepository();
        const wfId = "wf-linkmedia-preserve-mem-1";
        const mediaId = "media-linkmedia-preserve-mem-1";

        const initial = await repo.linkMedia({
            assetId: wfId,
            mediaId,
            role: "output",
            is_primary: true,
            metadata: { edit_type: "relight", source: "primary" },
        });
        assert.equal(initial.is_primary, true);
        assert.deepEqual(initial.metadata, { edit_type: "relight", source: "primary" });

        // Re-link without specifying is_primary / isPrimary / metadata (e.g. from SaveMedia / completeMedia)
        const relinked = await repo.linkMedia({
            assetId: wfId,
            mediaId,
            role: "output",
        });

        assert.equal(relinked.is_primary, true, "existing is_primary: true must NOT be clobbered to false");
        assert.deepEqual(
            relinked.metadata,
            { edit_type: "relight", source: "primary" },
            "existing metadata must NOT be clobbered to {}"
        );

        const primary = await repo.getPrimaryMedia(wfId);
        assert.equal(primary?.media_id, mediaId);
        assert.equal(primary?.is_primary, true);
    });

    it("in Supabase client mode: calling linkMedia without is_primary uses ignoreDuplicates: true and returns existing row intact", async () => {
        const repo = new AssetMediaRepository();
        const wfId = "wf-linkmedia-preserve-sb-1";
        const mediaId = "media-linkmedia-preserve-sb-1";
        const existingRow = {
            asset_id: wfId,
            media_id: mediaId,
            role: "output",
            is_primary: true,
            metadata: { edit_type: "angles" },
        };

        let capturedUpsertOpts = null;
        let fetchedExisting = false;

        const mockClient = {
            from: () => ({
                upsert: (_payload, opts) => {
                    capturedUpsertOpts = opts;
                    return {
                        select: () => ({
                            maybeSingle: async () => ({ data: null, error: null }),
                        }),
                    };
                },
                select: () => {
                    const chain = {
                        eq: () => chain,
                        maybeSingle: async () => {
                            fetchedExisting = true;
                            return { data: existingRow, error: null };
                        },
                    };
                    return chain;
                },
            }),
        };

        repo._isMemoryMode = () => false;
        repo._getClientOrThrow = () => mockClient;

        const result = await repo.linkMedia({
            assetId: wfId,
            mediaId,
            role: "output",
        });

        assert.deepEqual(capturedUpsertOpts, {
            onConflict: "asset_id,media_id",
            ignoreDuplicates: true,
        });
        assert.equal(fetchedExisting, true, "must fetch existing row when ignoreDuplicates skips duplicate insert");
        assert.equal(result.is_primary, true);
        assert.deepEqual(result.metadata, { edit_type: "angles" });
    });
});

describe("T6: Versioned asset_media, Non-Shadowed Metadata, Asset Ops RPCs & DELETE /api/media/:id", () => {
    it("AssetMediaRepository.findVersionsByAsset & getPrimaryMedia preserve media.metadata without overwriting it with empty asset_media.metadata", async () => {
        const repo = new AssetMediaRepository();
        const rowsData = [
            {
                id: "link-v1",
                asset_id: "asset-meta-1",
                media_id: "m-v1",
                version_number: 1,
                parent_media_id: null,
                role: "original",
                is_primary: false,
                metadata: {},
                created_at: "2026-01-01T00:00:00Z",
                media: {
                    id: "m-v1",
                    url: "https://cdn.example.com/v1.png",
                    status: "success",
                    media_type: "image",
                    metadata: { width: 1920, height: 1080 },
                },
            },
            {
                id: "link-v2",
                asset_id: "asset-meta-1",
                media_id: "m-v2",
                version_number: 2,
                parent_media_id: "m-v1",
                role: "edit",
                is_primary: true,
                metadata: { edit_label: "relight-warm" },
                created_at: "2026-01-02T00:00:00Z",
                media: {
                    id: "m-v2",
                    url: "https://cdn.example.com/v2.png",
                    status: "success",
                    media_type: "image",
                    metadata: { width: 1920, height: 1080 },
                },
            },
        ];
        repo.client = () => ({
            from(table) {
                assert.equal(table, "asset_media");
                const q = {
                    select: () => q,
                    eq: () => q,
                    order: () => q,
                    limit: () => q,
                    maybeSingle: async () => ({ data: rowsData[1], error: null }),
                    then: (resolve, reject) => Promise.resolve({ data: rowsData, error: null }).then(resolve, reject),
                };
                return q;
            },
        });

        const versions = await repo.findVersionsByAsset("asset-meta-1");
        assert.equal(versions.length, 2);
        assert.equal(versions[0].version_number, 1);
        assert.equal(versions[0].width, 1920);
        assert.equal(versions[0].height, 1080);
        assert.deepEqual(versions[0].metadata, { width: 1920, height: 1080 }, "media.metadata must not be overwritten with empty {}");
        assert.deepEqual(versions[0].mediaMetadata, { width: 1920, height: 1080 });
        assert.deepEqual(versions[0].linkMetadata, {});

        assert.equal(versions[1].version_number, 2);
        assert.equal(versions[1].parent_media_id, "m-v1");
        assert.deepEqual(versions[1].metadata, { width: 1920, height: 1080, edit_label: "relight-warm" });
        assert.deepEqual(versions[1].mediaMetadata, { width: 1920, height: 1080 });
        assert.deepEqual(versions[1].linkMetadata, { edit_label: "relight-warm" });
    });

    it("createAssetPlaceholderAtomic invokes create_asset_placeholder_atomic RPC with lowercase source_type, source_asset_id, asset_metadata, media_type & metadata; fallback forwards all fields", async () => {
        const { createAssetPlaceholderAtomic } = await import("#media/tools");
        let capturedRpcName = null;
        let capturedRpcParams = null;

        const rpcClient = {
            rpc: async (name, params) => {
                capturedRpcName = name;
                capturedRpcParams = params;
                return {
                    data: {
                        asset_id: "asset-rpc-1",
                        workflow_id: "asset-rpc-1",
                        media_id: "media-rpc-1",
                        version_number: 1,
                        role: "output",
                        source_type: "generation",
                        source_asset_id: "asset-parent-9",
                        media_type: "video",
                    },
                    error: null,
                };
            },
        };

        const rpcRes = await createAssetPlaceholderAtomic(
            {},
            {
                assetId: "asset-rpc-1",
                mediaId: "media-rpc-1",
                projectId: "proj-1",
                userId: "user-1",
                displayName: "I2V Shot",
                workflowType: "GENERATION",
                sourceAssetId: "asset-parent-9",
                assetMetadata: { prompt_tag: "hero" },
                stepId: "video_generation",
                mediaType: "video",
                metadata: { duration_ms: 5000, fps: 24 },
                rpcClient,
            }
        );

        assert.equal(capturedRpcName, "create_asset_placeholder_atomic");
        assert.equal(capturedRpcParams.p_source_type, "generation");
        assert.equal(capturedRpcParams.p_source_asset_id, "asset-parent-9");
        assert.deepEqual(capturedRpcParams.p_asset_metadata, { prompt_tag: "hero" });
        assert.equal(capturedRpcParams.p_media_type, "video");
        assert.deepEqual(capturedRpcParams.p_metadata, { duration_ms: 5000, fps: 24 });
        assert.equal(rpcRes.assetId, "asset-rpc-1");
        assert.equal(rpcRes.workflowId, "asset-rpc-1");
        assert.equal(rpcRes.versionNumber, 1);
        assert.equal(rpcRes.sourceAssetId, "asset-parent-9");
        assert.equal(rpcRes.atomic, true);

        // Fallback path forwards source_type, source_asset_id, media_type, metadata
        let fallbackAssetPayload = null;
        let fallbackMediaPayload = null;
        let fallbackLinkPayload = null;
        const mockDb = {
            assets: {
                createAsset: async (payload) => {
                    fallbackAssetPayload = payload;
                    return payload;
                },
            },
            media: {
                createMedia: async (payload) => {
                    fallbackMediaPayload = payload;
                    return payload;
                },
            },
            assetMedia: {
                linkMedia: async (payload) => {
                    fallbackLinkPayload = payload;
                    return payload;
                },
            },
        };

        const fbRes = await createAssetPlaceholderAtomic(mockDb, {
            assetId: "asset-fb-1",
            mediaId: "media-fb-1",
            projectId: "proj-1",
            userId: "user-1",
            displayName: "Fallback Audio",
            sourceType: "generation",
            sourceAssetId: "asset-origin-1",
            stepId: "audio_generation",
            mediaType: "audio",
            metadata: { duration_ms: 3200 },
        });

        assert.equal(fbRes.atomic, false);
        assert.equal(fallbackAssetPayload.source_type, "generation");
        assert.equal(fallbackAssetPayload.source_asset_id, "asset-origin-1");
        assert.equal(fallbackMediaPayload.media_type, "audio");
        assert.deepEqual(fallbackMediaPayload.metadata, { duration_ms: 3200 });
        assert.equal(fallbackLinkPayload.assetId, "asset-fb-1");
        assert.equal(fallbackLinkPayload.isPrimary, true);
    });

    it("appendMediaToAsset invokes attachVersion (attach_asset_media) with parentMediaId, role: 'edit', and primary swap", async () => {
        const { appendMediaToAsset } = await import("#media/tools");
        let attachCall = null;

        const mockDb = {
            media: {
                createMedia: async (payload) => ({ id: "media-edit-v2", ...payload }),
            },
            assetMedia: {
                attachVersion: async (params) => {
                    attachCall = params;
                    return {
                        id: "link-v2",
                        asset_id: params.assetId,
                        workflow_id: params.assetId,
                        media_id: params.mediaId,
                        version_number: 2,
                        parent_media_id: params.parentMediaId,
                        role: params.role,
                        is_primary: params.setPrimary,
                    };
                },
            },
        };

        const result = await appendMediaToAsset(mockDb, {
            assetId: "asset-edit-1",
            mediaData: {
                project_id: "proj-1",
                step_id: "relight",
                url: null,
                generation_config: { source_media_id: "media-orig-v1" },
            },
            role: "edit",
            parentMediaId: "media-orig-v1",
            setAsPrimary: true,
            initialStatus: "processing",
        });

        assert.ok(attachCall);
        assert.equal(attachCall.assetId, "asset-edit-1");
        assert.equal(attachCall.mediaId, "media-edit-v2");
        assert.equal(attachCall.parentMediaId, "media-orig-v1");
        assert.equal(attachCall.role, "edit");
        assert.equal(attachCall.setPrimary, true);
        assert.equal(result.version_number, 2);
        assert.equal(result.parent_media_id, "media-orig-v1");
        assert.equal(result.is_primary, true);
    });

    it("DELETE /v1/media/:id is mounted on mediaRouter without shadowing /v1/assets/* routes", async () => {
        const mediaApi = await import("#media/api");
        const { mediaRouter, assetsRouter } = mediaApi;

        assert.equal(mediaApi.mediaIngestRouter, undefined, "Retired mediaIngestRouter must not be exported");
        assert.equal(mediaApi.workflowsRouter, undefined, "Retired workflowsRouter must not be exported");

        const mediaRoutes = mediaRouter.stack
            .filter((layer) => layer.route)
            .map((layer) => `${Object.keys(layer.route.methods).map((m) => m.toUpperCase()).join(",")} ${layer.route.path}`);
        const assetRoutes = assetsRouter.stack
            .filter((layer) => layer.route)
            .map((layer) => `${Object.keys(layer.route.methods).map((m) => m.toUpperCase()).join(",")} ${layer.route.path}`);

        assert.ok(mediaRoutes.includes("GET /"), `Expected GET / on mediaRouter, got: ${JSON.stringify(mediaRoutes)}`);
        assert.ok(mediaRoutes.includes("POST /"), `Expected POST / on mediaRouter, got: ${JSON.stringify(mediaRoutes)}`);
        assert.ok(mediaRoutes.includes("GET /:id"), `Expected GET /:id on mediaRouter, got: ${JSON.stringify(mediaRoutes)}`);
        assert.ok(mediaRoutes.includes("DELETE /:id"), `Expected DELETE /:id on mediaRouter, got: ${JSON.stringify(mediaRoutes)}`);
        assert.ok(assetRoutes.includes("GET /"));
        assert.ok(assetRoutes.includes("POST /"));
        assert.ok(assetRoutes.includes("PATCH /:id"));
        assert.ok(assetRoutes.includes("DELETE /:id"));
        assert.ok(assetRoutes.includes("POST /:id/versions"));
        assert.ok(assetRoutes.includes("DELETE /:id/versions/:media_id"));
        assert.ok(assetRoutes.includes("POST /:id/versions/:media_id/detach"));
    });

    it("getAssetPrimaryMedia resolves primary media and falls back to parent_media_id when primary is failed", async () => {
        const { getAssetPrimaryMedia } = await import("#media/tools");
        const fakeRepo = {
            findByAsset: async () => [
                {
                    id: "m-v1",
                    media_id: "m-v1",
                    url: "https://cdn.example.com/v1.png",
                    status: "success",
                    role: "original",
                    version_number: 1,
                    parent_media_id: null,
                    is_primary: false,
                },
                {
                    id: "m-v2",
                    media_id: "m-v2",
                    url: null,
                    status: "failed",
                    role: "edit",
                    version_number: 2,
                    parent_media_id: "m-v1",
                    is_primary: true,
                },
            ],
        };

        const resolved = await getAssetPrimaryMedia("asset-1", { assetMediaRepository: fakeRepo });
        assert.equal(resolved?.mediaId, "m-v1");
        assert.equal(resolved?.versionNumber, 1);
        assert.equal(resolved?.url, "https://cdn.example.com/v1.png");
    });
});
