import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as container from "../../src/container.js";
import { db, assetService } from "../../src/container.js";
import { consumeJobs, FlowValidationError } from "#flow-engine/tools";
import express from "express";
import http from "node:http";
import v1Router from "../../src/api/v1/routes.js";
import { extractRoutes } from "../../scripts/dump-routes.js";
import { supabase, supabaseAdmin } from "#shared/db/supabase.js";
import { redisConnection, workerRedisConnection, rateLimitRedisConnection } from "#shared/redis";

describe("RC1.1-R4 — Route Table Completeness & Service Ownership Boundary Tests", () => {
  let server;
  let baseUrl;
  let origGetUser;

  const ALICE_ID          = "00000000-0000-0000-0000-000000000099";
  const FOREIGN_ASSET_ID  = "00000000-0000-0000-0000-000000000001";
  const FOREIGN_MEDIA_ID  = "00000000-0000-0000-0000-000000000002";
  const FOREIGN_PROJ_ID   = "00000000-0000-0000-0000-000000000003";
  const FOREIGN_FOLDER_ID = "00000000-0000-0000-0000-000000000088";
  const FOREIGN_CHAR_ID   = "00000000-0000-0000-0000-000000000031";
  const FOREIGN_ELEM_ID   = "00000000-0000-0000-0000-000000000041";
  const FOREIGN_TX_ID     = "00000000-0000-0000-0000-000000000061";
  const FOREIGN_USER_ID   = "00000000-0000-0000-0000-000000000005";

  after(async () => {
    supabase.auth.getUser = origGetUser;
    try {
      await redisConnection?.quit().catch(() => redisConnection?.disconnect());
      await workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect());
      await rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect());
    } catch {}
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  before(async () => {
    origGetUser = supabase.auth.getUser;
    supabase.auth.getUser = async (token) => {
      if (token === "alice-token") {
        return { data: { user: { id: ALICE_ID } }, error: null };
      }
      return { data: { user: null }, error: new Error("Invalid token") };
    };

    const app = express();
    app.use(express.json());
    app.use("/v1", v1Router);
    app.use((req, res) => {
      res.status(404).json({ ok: false, message: "Route not found" });
    });
    app.use((err, req, res, next) => {
      res.status(err.statusCode || 500).json({
        ok: false,
        message: err.message,
      });
    });

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  // Authenticated requests as Alice without internal S2S secret bypass
  const reqAlice = (routePath, options = {}) => {
    return fetch(`${baseUrl}${routePath}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer alice-token",
        ...(options.headers || {}),
      },
    });
  };

  async function assertV1ForeignNotFound(res, label) {
    assert.equal(res.status, 404, `${label}: expected HTTP 404, got ${res.status}`);
    const body = await res.json();
    assert.equal(
      body.error?.type,
      "not_found_error",
      `${label}: expected canonical v1 error.type="not_found_error", got ${JSON.stringify(body)}`
    );
    assert.notEqual(
      body.error?.code,
      "route_not_found",
      `${label}: route must match live handler and refuse ownership, not hit v1NotFoundHandler`
    );
    return body;
  }

  // Mock repositories to return foreign ownership for test entities
  let origVerifyAsset;
  let origVerifyAssetBulk;
  let origVerifyMedia;
  let origDbProjectsFindByUser;
  let origDbProjectsFindById;
  let origDbProjectsFindOwnedProject;
  let origDbProjectsFindOwnedWithThumbnail;
  let origDbAssetsFindByProjectsPaginated;
  let origDbAssetsFindByIdInProjects;
  let origDbAssetsFindById;
  let origDbAssetsRestoreAsset;
  let origDbAssetMediaFindByMedia;
  let origDbMediaFindById;
  let origDbMediaFindOwnershipRecord;
  let origDbCharactersFindByCharacterId;
  let origDbCharactersFindById;
  let origDbElementsResolveRecord;
  let origDbElementsFindById;
  let origDbFoldersFindOwned;
  let origDbFoldersFindOwnedInProject;
  let origDbFoldersListByProject;

  let origSupabaseFrom;
  let origSupabaseAdminFrom;

  beforeEach(() => {
    origSupabaseFrom = supabase.from;
    origSupabaseAdminFrom = supabaseAdmin.from;
    const mockFrom = (table) => {
      if (table === "project") {
        return {
          select: () => ({
            eq: (col, val) => ({
              single: async () => {
                if (val === FOREIGN_PROJ_ID) {
                  return { data: { id: FOREIGN_PROJ_ID, user_id: FOREIGN_USER_ID }, error: null };
                }
                return { data: null, error: { message: "Project not found" } };
              },
            }),
          }),
          delete: () => ({
            eq: () => ({
              eq: async () => ({ error: null }),
            }),
          }),
          update: () => ({
            eq: () => ({
              eq: () => ({
                select: () => ({
                  single: async () => ({ data: null, error: { message: "Not found" } }),
                }),
              }),
            }),
          }),
        };
      }
      if (origSupabaseFrom) return origSupabaseFrom.call(supabase, table);
      return {};
    };
    supabase.from = mockFrom;
    supabaseAdmin.from = mockFrom;

    if (assetService?.authService) {
      origVerifyAsset = assetService.authService.verifyAssetOwnership;
      origVerifyAssetBulk = assetService.authService.verifyAssetOwnershipBulk;
      origVerifyMedia = assetService.authService.verifyMediaOwnership;

      assetService.authService.verifyAssetOwnership = async () => false;
      assetService.authService.verifyAssetOwnershipBulk = async () => null;
      assetService.authService.verifyMediaOwnership = async () => false;
    }

    if (db?.projects) {
      origDbProjectsFindByUser = db.projects.findByUser;
      origDbProjectsFindById = db.projects.findById;
      origDbProjectsFindOwnedProject = db.projects.findOwnedProject;
      origDbProjectsFindOwnedWithThumbnail = db.projects.findOwnedWithThumbnail;
      db.projects.findByUser = async (userId, projectId) => {
        if (projectId === FOREIGN_PROJ_ID) return [];
        return [{ id: "alice-proj-1", user_id: userId }];
      };
      db.projects.findById = async (id) => {
        if (id === FOREIGN_PROJ_ID) return { id: FOREIGN_PROJ_ID, user_id: FOREIGN_USER_ID };
        return null;
      };
      db.projects.findOwnedProject = async () => null;
      db.projects.findOwnedWithThumbnail = async () => null;
    }

    if (db?.assets) {
      origDbAssetsFindByProjectsPaginated = db.assets.findByProjectsPaginated;
      origDbAssetsFindByIdInProjects = db.assets.findByIdInProjects;
      origDbAssetsFindById = db.assets.findById;
      origDbAssetsRestoreAsset = db.assets.restoreAsset;

      db.assets.findByProjectsPaginated = async () => ({ workflows: [], total: 0 });
      db.assets.findByIdInProjects = async () => null;
      db.assets.findById = async () => null;
      db.assets.restoreAsset = async () => null;
    }

    if (db?.assetMedia) {
      origDbAssetMediaFindByMedia = db.assetMedia.findByMedia;
      db.assetMedia.findByMedia = async () => [];
    }

    if (db?.media) {
      origDbMediaFindById = db.media.findById;
      origDbMediaFindOwnershipRecord = db.media.findMediaOwnershipRecord;
      db.media.findById = async () => null;
      db.media.findMediaOwnershipRecord = async () => null;
    }

    if (db?.characters) {
      origDbCharactersFindByCharacterId = db.characters.findByCharacterId;
      origDbCharactersFindById = db.characters.findById;
      db.characters.findByCharacterId = async () => null;
      db.characters.findById = async () => null;
    }

    if (db?.elements) {
      origDbElementsResolveRecord = db.elements.resolveRecord;
      origDbElementsFindById = db.elements.findById;
      db.elements.resolveRecord = async () => null;
      db.elements.findById = async () => null;
    }

    if (db?.folders) {
      origDbFoldersFindOwned = db.folders.findOwned;
      origDbFoldersFindOwnedInProject = db.folders.findOwnedInProject;
      origDbFoldersListByProject = db.folders.listByProject;
      db.folders.findOwned = async () => null;
      db.folders.findOwnedInProject = async () => null;
      db.folders.listByProject = async () => [];
    }
  });

  afterEach(() => {
    if (assetService?.authService) {
      if (origVerifyAsset) assetService.authService.verifyAssetOwnership = origVerifyAsset;
      if (origVerifyAssetBulk) assetService.authService.verifyAssetOwnershipBulk = origVerifyAssetBulk;
      if (origVerifyMedia) assetService.authService.verifyMediaOwnership = origVerifyMedia;
    }
    if (db?.projects) {
      if (origDbProjectsFindByUser) db.projects.findByUser = origDbProjectsFindByUser;
      if (origDbProjectsFindById) db.projects.findById = origDbProjectsFindById;
      if (origDbProjectsFindOwnedProject) db.projects.findOwnedProject = origDbProjectsFindOwnedProject;
      if (origDbProjectsFindOwnedWithThumbnail) db.projects.findOwnedWithThumbnail = origDbProjectsFindOwnedWithThumbnail;
    }
    if (db?.assets) {
      if (origDbAssetsFindByProjectsPaginated) db.assets.findByProjectsPaginated = origDbAssetsFindByProjectsPaginated;
      if (origDbAssetsFindByIdInProjects) db.assets.findByIdInProjects = origDbAssetsFindByIdInProjects;
      if (origDbAssetsFindById) db.assets.findById = origDbAssetsFindById;
      if (origDbAssetsRestoreAsset) db.assets.restoreAsset = origDbAssetsRestoreAsset;
    }
    if (db?.assetMedia && origDbAssetMediaFindByMedia) {
      db.assetMedia.findByMedia = origDbAssetMediaFindByMedia;
    }
    if (db?.media) {
      if (origDbMediaFindById) db.media.findById = origDbMediaFindById;
      if (origDbMediaFindOwnershipRecord) db.media.findMediaOwnershipRecord = origDbMediaFindOwnershipRecord;
    }
    if (db?.characters) {
      if (origDbCharactersFindByCharacterId) db.characters.findByCharacterId = origDbCharactersFindByCharacterId;
      if (origDbCharactersFindById) db.characters.findById = origDbCharactersFindById;
    }
    if (db?.elements) {
      if (origDbElementsResolveRecord) db.elements.resolveRecord = origDbElementsResolveRecord;
      if (origDbElementsFindById) db.elements.findById = origDbElementsFindById;
    }
    if (db?.folders) {
      if (origDbFoldersFindOwned) db.folders.findOwned = origDbFoldersFindOwned;
      if (origDbFoldersFindOwnedInProject) db.folders.findOwnedInProject = origDbFoldersFindOwnedInProject;
      if (origDbFoldersListByProject) db.folders.listByProject = origDbFoldersListByProject;
    }
    if (origSupabaseFrom) {
      supabase.from = origSupabaseFrom;
    }
    if (origSupabaseAdminFrom) {
      supabaseAdmin.from = origSupabaseAdminFrom;
    }
  });

  // ── PART 1: Service-Checked `/v1/*` Route Boundary Tests (Foreign User => 404 not_found_error) ──

  // Projects (/v1/projects/:id)
  it("TEST R4-1: GET /v1/projects/:id for foreign project returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/projects/${FOREIGN_PROJ_ID}`);
    await assertV1ForeignNotFound(res, "GET /v1/projects/:id");
  });

  it("TEST R4-2: PATCH /v1/projects/:id for foreign project returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/projects/${FOREIGN_PROJ_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Hacked" }),
    });
    await assertV1ForeignNotFound(res, "PATCH /v1/projects/:id");
  });

  it("TEST R4-3: DELETE /v1/projects/:id for foreign project returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/projects/${FOREIGN_PROJ_ID}`, { method: "DELETE" });
    await assertV1ForeignNotFound(res, "DELETE /v1/projects/:id");
  });

  // Folders (/v1/folders/:id)
  it("TEST R4-4: GET /v1/folders/:id for foreign folder returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/folders/${FOREIGN_FOLDER_ID}`);
    await assertV1ForeignNotFound(res, "GET /v1/folders/:id");
  });

  it("TEST R4-5: PATCH /v1/folders/:id for foreign folder returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/folders/${FOREIGN_FOLDER_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Hacked" }),
    });
    await assertV1ForeignNotFound(res, "PATCH /v1/folders/:id");
  });

  it("TEST R4-6: DELETE /v1/folders/:id for foreign folder returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/folders/${FOREIGN_FOLDER_ID}`, { method: "DELETE" });
    await assertV1ForeignNotFound(res, "DELETE /v1/folders/:id");
  });

  // Trash (/v1/trash/:asset_id/* & bulk)
  it("TEST R4-7: POST /v1/trash/:asset_id/restore for foreign asset returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/trash/${FOREIGN_ASSET_ID}/restore`, { method: "POST" });
    await assertV1ForeignNotFound(res, "POST /v1/trash/:asset_id/restore");
  });

  it("TEST R4-8: DELETE /v1/trash/:asset_id for foreign asset returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/trash/${FOREIGN_ASSET_ID}`, { method: "DELETE" });
    await assertV1ForeignNotFound(res, "DELETE /v1/trash/:asset_id");
  });

  it("TEST R4-9: DELETE /v1/trash with foreign asset_ids or foreign project_id returns 404 not_found_error", async () => {
    const resAsset = await reqAlice("/v1/trash", {
      method: "DELETE",
      body: JSON.stringify({ asset_ids: [FOREIGN_ASSET_ID] }),
    });
    await assertV1ForeignNotFound(resAsset, "DELETE /v1/trash (asset_ids)");

    const resProj = await reqAlice("/v1/trash", {
      method: "DELETE",
      body: JSON.stringify({ all: true, project_id: FOREIGN_PROJ_ID }),
    });
    await assertV1ForeignNotFound(resProj, "DELETE /v1/trash (project_id)");
  });

  // Media (/v1/media/:id)
  it("TEST R4-10: GET /v1/media/:id for foreign media returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/media/${FOREIGN_MEDIA_ID}`);
    await assertV1ForeignNotFound(res, "GET /v1/media/:id");
  });

  it("TEST R4-11: DELETE /v1/media/:id for foreign media returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/media/${FOREIGN_MEDIA_ID}`, { method: "DELETE" });
    await assertV1ForeignNotFound(res, "DELETE /v1/media/:id");
  });

  // Assets (/v1/assets/:id/*)
  it("TEST R4-12: GET /v1/assets/:id for foreign asset returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/assets/${FOREIGN_ASSET_ID}`);
    await assertV1ForeignNotFound(res, "GET /v1/assets/:id");
  });

  it("TEST R4-13: PATCH /v1/assets/:id for foreign asset returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/assets/${FOREIGN_ASSET_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Hacked" }),
    });
    await assertV1ForeignNotFound(res, "PATCH /v1/assets/:id");
  });

  it("TEST R4-14: DELETE /v1/assets/:id for foreign asset returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/assets/${FOREIGN_ASSET_ID}`, { method: "DELETE" });
    await assertV1ForeignNotFound(res, "DELETE /v1/assets/:id");
  });

  it("TEST R4-15: GET /v1/assets/:id/versions for foreign asset returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/assets/${FOREIGN_ASSET_ID}/versions`);
    await assertV1ForeignNotFound(res, "GET /v1/assets/:id/versions");
  });

  it("TEST R4-16: POST /v1/assets/:id/versions for foreign asset returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/assets/${FOREIGN_ASSET_ID}/versions`, {
      method: "POST",
      body: JSON.stringify({ media_id: FOREIGN_MEDIA_ID }),
    });
    await assertV1ForeignNotFound(res, "POST /v1/assets/:id/versions");
  });

  it("TEST R4-17: DELETE /v1/assets/:id/versions/:media_id for foreign asset returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/assets/${FOREIGN_ASSET_ID}/versions/${FOREIGN_MEDIA_ID}`, {
      method: "DELETE",
    });
    await assertV1ForeignNotFound(res, "DELETE /v1/assets/:id/versions/:media_id");
  });

  it("TEST R4-18: POST /v1/assets/:id/versions/:media_id/detach for foreign asset returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/assets/${FOREIGN_ASSET_ID}/versions/${FOREIGN_MEDIA_ID}/detach`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    await assertV1ForeignNotFound(res, "POST /v1/assets/:id/versions/:media_id/detach");
  });

  // Characters (/v1/characters/:id/*)
  it("TEST R4-19: GET /v1/characters/:id for foreign character returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/characters/${FOREIGN_CHAR_ID}`);
    await assertV1ForeignNotFound(res, "GET /v1/characters/:id");
  });

  it("TEST R4-20: PATCH /v1/characters/:id for foreign character returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/characters/${FOREIGN_CHAR_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Hacked" }),
    });
    await assertV1ForeignNotFound(res, "PATCH /v1/characters/:id");
  });

  it("TEST R4-21: DELETE /v1/characters/:id for foreign character returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/characters/${FOREIGN_CHAR_ID}`, { method: "DELETE" });
    await assertV1ForeignNotFound(res, "DELETE /v1/characters/:id");
  });

  it("TEST R4-22: POST /v1/characters/:id/media for foreign character returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/characters/${FOREIGN_CHAR_ID}/media`, {
      method: "POST",
      body: JSON.stringify({ media_id: FOREIGN_MEDIA_ID, role: "detail" }),
    });
    await assertV1ForeignNotFound(res, "POST /v1/characters/:id/media");
  });

  it("TEST R4-23: DELETE /v1/characters/:id/media/:media_id for foreign character returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/characters/${FOREIGN_CHAR_ID}/media/${FOREIGN_MEDIA_ID}`, {
      method: "DELETE",
    });
    await assertV1ForeignNotFound(res, "DELETE /v1/characters/:id/media/:media_id");
  });

  // Elements (/v1/elements/:id/*)
  it("TEST R4-25: GET /v1/elements/:id for foreign element returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/elements/${FOREIGN_ELEM_ID}`);
    await assertV1ForeignNotFound(res, "GET /v1/elements/:id");
  });

  it("TEST R4-26: PATCH /v1/elements/:id for foreign element returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/elements/${FOREIGN_ELEM_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Hacked" }),
    });
    await assertV1ForeignNotFound(res, "PATCH /v1/elements/:id");
  });

  it("TEST R4-27: DELETE /v1/elements/:id for foreign element returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/elements/${FOREIGN_ELEM_ID}`, { method: "DELETE" });
    await assertV1ForeignNotFound(res, "DELETE /v1/elements/:id");
  });

  it("TEST R4-28: POST /v1/elements/:id/media for foreign element returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/elements/${FOREIGN_ELEM_ID}/media`, {
      method: "POST",
      body: JSON.stringify({ media_id: FOREIGN_MEDIA_ID }),
    });
    await assertV1ForeignNotFound(res, "POST /v1/elements/:id/media");
  });

  it("TEST R4-29: DELETE /v1/elements/:id/media/:media_id for foreign element returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/elements/${FOREIGN_ELEM_ID}/media/${FOREIGN_MEDIA_ID}`, {
      method: "DELETE",
    });
    await assertV1ForeignNotFound(res, "DELETE /v1/elements/:id/media/:media_id");
  });

  it("TEST R4-30: POST /v1/elements/:id/analyze for foreign element returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/elements/${FOREIGN_ELEM_ID}/analyze`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    await assertV1ForeignNotFound(res, "POST /v1/elements/:id/analyze");
  });

  // ── PART 2: Generic Automated Test — Walks Dumped Route Table & Asserts 100% Foreign Refusal Coverage ──

  it("TEST R4-GENERIC: Every authenticated route touching a resource ID has an explicit foreign-refusal test asserting 404/403", () => {
    const allRoutes = extractRoutes();
    const explicitRefusalRoutes = new Set([
      "DELETE /v1/assets/:id",
      "GET /v1/assets/:id",
      "PATCH /v1/assets/:id",
      "GET /v1/assets/:id/versions",
      "POST /v1/assets/:id/versions",
      "DELETE /v1/assets/:id/versions/:media_id",
      "POST /v1/assets/:id/versions/:media_id/detach",
      "DELETE /v1/characters/:id",
      "GET /v1/characters/:id",
      "PATCH /v1/characters/:id",
      "POST /v1/characters/:id/media",
      "DELETE /v1/characters/:id/media/:media_id",
      "DELETE /v1/elements/:id",
      "GET /v1/elements/:id",
      "PATCH /v1/elements/:id",
      "POST /v1/elements/:id/analyze",
      "POST /v1/elements/:id/media",
      "DELETE /v1/elements/:id/media/:media_id",
      "DELETE /v1/folders/:id",
      "GET /v1/folders/:id",
      "PATCH /v1/folders/:id",
      "DELETE /v1/media/:id",
      "GET /v1/media/:id",
      "DELETE /v1/projects/:id",
      "GET /v1/projects/:id",
      "PATCH /v1/projects/:id",
      "DELETE /v1/trash/:asset_id",
      "POST /v1/trash/:asset_id/restore",
    ]);

    const liveAuthParamRoutes = new Set();
    const violations = [];

    for (const r of allRoutes) {
      const isPublic = !r.middlewares.some((m) => m.toLowerCase().includes("auth"));
      if (isPublic) continue; // Public routes don't enforce tenant ownership

      const hasIdParam = r.path.includes(":");
      const routeKey = `${r.method} ${r.path}`;

      if (hasIdParam) {
        liveAuthParamRoutes.add(routeKey);
        if (!explicitRefusalRoutes.has(routeKey)) {
          violations.push(routeKey);
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      `Unprotected routes touching resource IDs found in router stack without explicit foreign refusal test:\n${violations.join("\n")}`
    );

    const staleRoutes = [...explicitRefusalRoutes].filter((r) => !liveAuthParamRoutes.has(r));
    assert.deepEqual(
      staleRoutes,
      [],
      `Stale routes in explicitRefusalRoutes no longer present in router stack:\n${staleRoutes.join("\n")}`
    );
  });

  it("Flow Engine default runtime wiring: container binds #flow-engine/tools with bindDefault: true without eager sockets or worker startup", async () => {
    assert.ok(container.flowEngine, "container.flowEngine must be instantiated");
    assert.equal(Object.isFrozen(container.flowEngine), true);
    assert.deepEqual(Object.keys(container.flowEngine).sort(), [
      "addJob",
      "consumeJobs",
      "deleteFlow",
      "deleteOldRuns",
      "getFlow",
      "getRun",
      "getStatus",
      "listFlows",
      "listNodeTypes",
      "listRuns",
      "runFlow",
      "saveFlow",
      "updateFlow",
      "validateFlow",
    ]);

    const nodeTypes = await container.flowEngine.listNodeTypes();
    const llmNode = nodeTypes.find((n) => n.name === "ai.llm");
    assert.ok(llmNode, "container.flowEngine must expose ai.llm via listNodeTypes()");
    assert.deepEqual(
      llmNode.properties.map((p) => p.key),
      ["model", "systemPrompt", "prompt"]
    );
    assert.ok(
      Array.isArray(llmNode.properties[0].options) && llmNode.properties[0].options.length >= 6,
      "ai.llm model property must dynamically hydrate LLM options from #models/tools"
    );

    const imageNode = nodeTypes.find((n) => n.name === "media.image");
    assert.ok(imageNode, "container.flowEngine must expose media.image via listNodeTypes()");
    assert.deepEqual(
      imageNode.properties.map((p) => p.key),
      ["model", "prompt", "config", "media"]
    );
    assert.ok(
      Array.isArray(imageNode.properties[0].options) && imageNode.properties[0].options.length >= 20,
      "media.image model property must dynamically hydrate image model options from #models/tools"
    );

    const upscaleNode = nodeTypes.find((n) => n.name === "media.upscale");
    assert.ok(upscaleNode, "container.flowEngine must expose media.upscale via listNodeTypes()");
    assert.equal(upscaleNode.visibility, "public");
    assert.equal(upscaleNode.layer, "base");
    assert.deepEqual(
      upscaleNode.properties.map((p) => p.key),
      ["model", "media", "config"]
    );
    assert.ok(
      Array.isArray(upscaleNode.properties[0].options) && upscaleNode.properties[0].options.length >= 9,
      "media.upscale model property must dynamically hydrate active image & video upscale options from #models/tools"
    );

    const preparePromptNode = nodeTypes.find((n) => n.name === "core.prepare_prompt");
    assert.ok(preparePromptNode, "container.flowEngine must expose core.prepare_prompt via listNodeTypes()");
    assert.equal(preparePromptNode.visibility, "public");
    assert.equal(preparePromptNode.layer, "base");
    assert.deepEqual(
      preparePromptNode.properties.map((p) => p.key),
      ["prompt", "characters", "elements", "media", "maxMedia"]
    );

    const ifNode = nodeTypes.find((n) => n.name === "core.if");
    assert.ok(ifNode, "container.flowEngine must expose core.if via listNodeTypes()");
    assert.equal(ifNode.visibility, "public");
    assert.equal(ifNode.layer, "base");
    assert.deepEqual(
      ifNode.outputs.map((o) => o.key),
      ["true", "false"]
    );
    assert.deepEqual(
      ifNode.properties.map((p) => p.key),
      ["conditions", "combinator", "options"]
    );

    const switchNode = nodeTypes.find((n) => n.name === "core.switch");
    assert.ok(switchNode, "container.flowEngine must expose core.switch via listNodeTypes()");
    assert.equal(switchNode.visibility, "public");
    assert.equal(switchNode.layer, "base");
    assert.equal(switchNode.dynamicOutputs, true);
    assert.deepEqual(
      switchNode.properties.map((p) => p.key),
      ["rules", "options"]
    );

    const setNode = nodeTypes.find((n) => n.name === "core.set");
    assert.ok(setNode, "container.flowEngine must expose core.set via listNodeTypes()");
    assert.equal(setNode.visibility, "public");
    assert.equal(setNode.layer, "base");
    assert.deepEqual(
      setNode.properties.map((p) => p.key),
      [
        "mode",
        "assignments",
        "jsonOutput",
        "includeOtherFields",
        "include",
        "includeFields",
        "excludeFields",
        "options",
      ]
    );

    const mergeNode = nodeTypes.find((n) => n.name === "core.merge");
    assert.ok(mergeNode, "container.flowEngine must expose core.merge via listNodeTypes()");
    assert.equal(mergeNode.visibility, "public");
    assert.equal(mergeNode.layer, "base");
    assert.equal(mergeNode.dynamicInputs, true);
    assert.deepEqual(
      mergeNode.properties.map((p) => p.key),
      ["mode", "combineBy", "mergeByFields", "joinMode", "useDataOfInput", "numberInputs", "options"]
    );

    const stopAndErrorNode = nodeTypes.find((n) => n.name === "core.stop_and_error");
    assert.ok(stopAndErrorNode, "container.flowEngine must expose core.stop_and_error via listNodeTypes()");
    assert.equal(stopAndErrorNode.visibility, "public");
    assert.equal(stopAndErrorNode.layer, "base");
    assert.deepEqual(stopAndErrorNode.outputs, []);
    assert.deepEqual(
      stopAndErrorNode.properties.map((p) => p.key),
      ["errorType", "errorMessage", "errorObject"]
    );

    const filterNode = nodeTypes.find((n) => n.name === "core.filter");
    assert.ok(filterNode, "container.flowEngine must expose core.filter via listNodeTypes()");
    assert.equal(filterNode.visibility, "public");
    assert.equal(filterNode.layer, "base");
    assert.deepEqual(
      filterNode.outputs.map((o) => o.key),
      ["main"]
    );
    assert.deepEqual(
      filterNode.properties.map((p) => p.key),
      ["conditions", "combinator", "options"]
    );

    const splitOutNode = nodeTypes.find((n) => n.name === "core.split_out");
    assert.ok(splitOutNode, "container.flowEngine must expose core.split_out via listNodeTypes()");
    assert.equal(splitOutNode.visibility, "public");
    assert.equal(splitOutNode.layer, "base");
    assert.deepEqual(
      splitOutNode.outputs.map((o) => o.key),
      ["main"]
    );
    assert.deepEqual(
      splitOutNode.properties.map((p) => p.key),
      ["fieldToSplitOut", "include", "fieldsToInclude", "options"]
    );

    const aggregateNode = nodeTypes.find((n) => n.name === "core.aggregate");
    assert.ok(aggregateNode, "container.flowEngine must expose core.aggregate via listNodeTypes()");
    assert.equal(aggregateNode.visibility, "public");
    assert.equal(aggregateNode.layer, "base");
    assert.deepEqual(
      aggregateNode.outputs.map((o) => o.key),
      ["main"]
    );
    assert.deepEqual(
      aggregateNode.properties.map((p) => p.key),
      [
        "aggregate",
        "fieldsToAggregate",
        "destinationFieldName",
        "include",
        "fieldsToInclude",
        "fieldsToExclude",
        "options",
      ]
    );

    const runModelNode = nodeTypes.find((n) => n.name === "models.run");
    assert.ok(runModelNode, "container.flowEngine must expose models.run via listNodeTypes()");
    assert.equal(runModelNode.visibility, "public");
    assert.equal(runModelNode.layer, "base");
    assert.deepEqual(
      runModelNode.properties.map((p) => p.key),
      ["model", "config"]
    );
    assert.ok(
      Array.isArray(runModelNode.properties[0].options) && runModelNode.properties[0].options.length >= 100,
      "models.run model property must dynamically hydrate >= 100 active models from #models/tools"
    );

    const executeFlowNode = nodeTypes.find((n) => n.name === "core.execute_flow");
    assert.ok(executeFlowNode, "container.flowEngine must expose core.execute_flow via listNodeTypes()");
    assert.equal(executeFlowNode.version, 1);
    assert.equal(executeFlowNode.visibility, "public");
    assert.equal(executeFlowNode.layer, "base");
    assert.deepEqual(
      executeFlowNode.properties.map((p) => p.key),
      ["source", "workflowId", "workflowJson", "mode", "workflowInputs"]
    );

    const loopNode = nodeTypes.find((n) => n.name === "core.loop");
    assert.ok(loopNode, "container.flowEngine must expose core.loop via listNodeTypes()");
    assert.equal(loopNode.version, 1);
    assert.equal(loopNode.visibility, "public");
    assert.equal(loopNode.layer, "base");
    assert.deepEqual(
      loopNode.properties.map((p) => p.key),
      [
        "source",
        "workflowId",
        "workflowJson",
        "mode",
        "count",
        "conditions",
        "combinator",
        "options",
        "maxIterations",
        "outputMode",
        "onMaxIterations",
        "workflowInputs",
      ]
    );

    const sortNode = nodeTypes.find((n) => n.name === "core.sort");
    assert.ok(sortNode, "container.flowEngine must expose core.sort via listNodeTypes()");
    assert.equal(sortNode.version, 1);
    assert.equal(sortNode.visibility, "public");
    assert.equal(sortNode.layer, "base");
    assert.deepEqual(sortNode.properties.map((p) => p.key), ["type", "sortFields", "options"]);

    const limitNode = nodeTypes.find((n) => n.name === "core.limit");
    assert.ok(limitNode, "container.flowEngine must expose core.limit via listNodeTypes()");
    assert.equal(limitNode.version, 1);
    assert.equal(limitNode.visibility, "public");
    assert.equal(limitNode.layer, "base");
    assert.deepEqual(limitNode.properties.map((p) => p.key), ["maxItems", "keep"]);

    const removeDuplicatesNode = nodeTypes.find((n) => n.name === "core.remove_duplicates");
    assert.ok(
      removeDuplicatesNode,
      "container.flowEngine must expose core.remove_duplicates via listNodeTypes()"
    );
    assert.equal(removeDuplicatesNode.version, 1);
    assert.equal(removeDuplicatesNode.visibility, "public");
    assert.equal(removeDuplicatesNode.layer, "base");
    assert.deepEqual(removeDuplicatesNode.properties.map((p) => p.key), [
      "compare",
      "fieldsToExclude",
      "fieldsToCompare",
      "options",
    ]);

    assert.equal(
      nodeTypes.some((n) => n.name === "workspace.save_media"),
      false,
      "workspace.save_media is a system node and must stay hidden from default public listNodeTypes()"
    );
    assert.equal(
      nodeTypes.some((n) => n.name === "workspace.resolve_media"),
      false,
      "workspace.resolve_media is a system node and must stay hidden from default public listNodeTypes()"
    );
    const allNodeTypes = await container.flowEngine.listNodeTypes({ includeSystem: true });
    const saveMediaNode = allNodeTypes.find((n) => n.name === "workspace.save_media");
    assert.ok(saveMediaNode, "container.flowEngine must expose workspace.save_media when includeSystem is true");
    assert.equal(saveMediaNode.visibility, "system");
    assert.deepEqual(
      saveMediaNode.properties.map((p) => p.key),
      ["url", "projectId", "folderId", "mediaId", "displayName"]
    );

    const resolveMediaNode = allNodeTypes.find((n) => n.name === "workspace.resolve_media");
    assert.ok(resolveMediaNode, "container.flowEngine must expose workspace.resolve_media when includeSystem is true");
    assert.equal(resolveMediaNode.visibility, "system");
    assert.deepEqual(
      resolveMediaNode.properties.map((p) => p.key),
      ["references", "slots"]
    );

    await assert.rejects(
      () => consumeJobs({ concurrency: 99 }),
      (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_CONCURRENCY"
    );
  });
});
