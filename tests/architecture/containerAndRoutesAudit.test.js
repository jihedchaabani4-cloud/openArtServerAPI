import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as container from "../../src/container.js";
import { db, assetService, projectReadService } from "../../src/container.js";
import { WorkflowDispatchService } from "#generation/tools";
import {
    AssetService,
    AssetMediaService,
    MediaUploadService,
    MediaService,
    MediaWorkflowLifecycleService,
    ElementService,
    ElementMediaService,
    ElementMediaRepository,
    CharacterService,
    CharacterMediaService,
    CharacterMediaRepository,
} from "#media/tools";
import { TrashService } from "#workspace/tools";
import { configureBilling, BillingNotFoundError } from "#billing/tools";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import http from "node:http";
import apiRouter from "../../src/api/routes.js";
import v1Router from "../../src/api/v1/routes.js";
import { extractRoutes } from "../../scripts/dump-routes.js";
import { supabase, supabaseAdmin } from "#shared/db/supabase.js";
import { redisConnection, workerRedisConnection, rateLimitRedisConnection } from "#shared/redis";

// ─── Source: containerWiringBoundary.test.js ───
{
describe("Container Service Graph & Dependency Wiring Boundary", () => {
    it("asserts that every AssetMediaService reachable from the container holds the exact same mediaUploadService instance", () => {
        // 1. Root MediaUploadService exists in container
        assert.ok(container.mediaUploadService, "container.mediaUploadService must be instantiated");
        assert.ok(container.mediaUploadService instanceof MediaUploadService, "must be instance of MediaUploadService");
        assert.equal(typeof container.mediaUploadService.discard, "function", "must expose discard method");

        const rootUploadService = container.mediaUploadService;

        // 2. AssetService and its AssetMediaService
        assert.ok(container.assetService instanceof AssetService, "assetService must be AssetService");
        assert.ok(container.assetService.mediaService instanceof AssetMediaService, "assetService.mediaService must be AssetMediaService");
        assert.equal(
            container.assetService.mediaService.mediaUploadService,
            rootUploadService,
            "assetService.mediaService must hold the container's mediaUploadService instance"
        );
        assert.ok(container.assetService.authService, "assetService must have authService");
        assert.equal(
            container.assetService.mediaService.authService,
            container.assetService.authService,
            "assetService.mediaService must hold assetService.authService"
        );
        assert.equal(
            typeof container.assetService.mediaService.authService.verifyAssetOwnership,
            "function",
            "authService must provide verifyAssetOwnership"
        );

        // 3. Container exported assetMediaService alias
        assert.equal(
            container.assetMediaService,
            container.assetService.mediaService,
            "container.assetMediaService must be the exact instance on assetService.mediaService"
        );
        assert.equal(
            container.assetMediaService.mediaUploadService,
            rootUploadService,
            "container.assetMediaService must hold root mediaUploadService"
        );
        assert.equal(
            container.assetMediaService.authService,
            container.assetService.authService,
            "container.assetMediaService must hold assetService.authService"
        );

        // 4. AssetUploadService and its attached AssetMediaService
        assert.ok(container.assetUploadService, "container.assetUploadService must be instantiated");
        assert.equal(
            container.assetUploadService.mediaUploadService,
            rootUploadService,
            "assetUploadService.mediaUploadService must hold root mediaUploadService"
        );
        assert.ok(
            container.assetUploadService.assetMediaService instanceof AssetMediaService,
            "assetUploadService.assetMediaService must be instance of AssetMediaService"
        );
        assert.equal(
            container.assetUploadService.assetMediaService.mediaUploadService,
            rootUploadService,
            "assetUploadService.assetMediaService must hold root mediaUploadService"
        );

        // 5. ElementMediaService: standalone wiring (decoupled from workflowMediaService & workflow authService)
        assert.ok(container.db.elementMedia instanceof ElementMediaRepository, "container.db.elementMedia must be ElementMediaRepository");
        assert.ok(container.elementMediaService, "container.elementMediaService must be instantiated");
        assert.equal(
            container.elementMediaService.mediaUploadService,
            rootUploadService,
            "elementMediaService.mediaUploadService must hold root mediaUploadService"
        );
        assert.equal(
            container.elementMediaService.assetMediaService,
            undefined,
            "elementMediaService must be decoupled from assetMediaService"
        );
        assert.equal(
            container.elementMediaService.workflowMediaService,
            undefined,
            "elementMediaService must be decoupled from workflowMediaService"
        );
        assert.equal(
            container.elementMediaService.authService,
            undefined,
            "elementMediaService must be decoupled from asset authService"
        );
        assert.equal(
            container.elementMediaService.mediaIngestionService,
            undefined,
            "elementMediaService.mediaIngestionService must be removed"
        );
        assert.equal(
            container.elementMediaService.assetService,
            undefined,
            "elementMediaService must be decoupled from assetService"
        );
        assert.equal(
            container.elementMediaService.workflowService,
            undefined,
            "elementMediaService.workflowService must be removed"
        );

        // 6. CharacterService & CharacterMediaService: standalone wiring (decoupled from assetService)
        assert.ok(container.db.characterMedia instanceof CharacterMediaRepository, "container.db.characterMedia must be CharacterMediaRepository");
        assert.ok(container.characterService, "container.characterService must be instantiated");
        assert.equal(
            container.characterService.assetService,
            undefined,
            "characterService must be decoupled from assetService"
        );
        assert.equal(
            container.characterService.workflowService,
            undefined,
            "characterService must be decoupled from workflowService"
        );
        assert.equal(
            container.characterMediaService.mediaUploadService,
            rootUploadService,
            "characterMediaService.mediaUploadService must hold root mediaUploadService"
        );
    });

    it("behavioral wiring: attachMediaItems failure triggers storageKey discard on shared mediaUploadService through the real container service graph", async () => {
        const deletedPaths = [];
        const originalDeleteFiles = container.storageService.deleteFiles;
        const originalUpload = container.storageService.upload;
        const originalProviderDeleteFiles = container.storageService.provider?.deleteFiles;

        const originalDbProjectsFindById = container.db.projects.findById;
        const originalDbProjectsFindByUser = container.db.projects.findByUser;
        const originalDbAssetsCreate = container.db.assets.createAsset;
        const originalDbAssetsDeleteById = container.db.assets.deleteById;
        const originalDbAssetsFindById = container.db.assets.findById;
        const originalDbMediaCreate = container.db.media.createMedia;
        const originalVerifyAssetOwnership = container.assetMediaService.authService.verifyAssetOwnership;

        const VALID_PNG_BUFFER = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
            "base64"
        );

        try {
            container.storageService.upload = async (path) => `https://mock.storage/${path}`;
            container.storageService.deleteFiles = async (paths) => {
                deletedPaths.push(...paths);
                return { deletedCount: paths.length, failures: [] };
            };
            if (container.storageService.provider) {
                container.storageService.provider.deleteFiles = async (paths) => {
                    deletedPaths.push(...paths);
                    return { data: paths.map((p) => ({ name: p })), error: null };
                };
            }

            const mockAsset = {
                id: "wf-wiring-new",
                user_id: "user-wiring-1",
                project_id: "proj-wiring-1",
                workflow_type: "UPLOAD",
            };
            container.db.projects.findById = async (id) => ({ id, user_id: "user-wiring-1" });
            container.db.projects.findByUser = async (uid, pid) => [{ id: pid, user_id: uid }];
            container.db.assets.createAsset = async (data) => ({ ...mockAsset, ...data });
            container.db.assets.findById = async () => mockAsset;
            container.db.assets.deleteById = async () => ({ deleted: true });
            container.assetMediaService.authService.verifyAssetOwnership = async (id, uid) => (uid === "user-wiring-1");

            // Simulate failure inside attachMediaItems (e.g. media insert failure or attach RPC failure)
            container.db.media.createMedia = async () => {
                throw new Error("Simulated DB failure during attach");
            };

            await assert.rejects(
                () => container.assetUploadService.uploadAsset({
                    source: { buffer: VALID_PNG_BUFFER, originalName: "test-wiring-file.png" },
                    userId: "user-wiring-1",
                    projectId: "proj-wiring-1",
                }),
                /Simulated DB failure during attach/
            );

            assert.ok(deletedPaths.length > 0, "storageService.deleteFiles must have received discarded storage keys");
            assert.ok(
                deletedPaths.some((p) => p.includes("user-wiring-1/uploads/")),
                `discarded paths must include uploaded user key, got: ${JSON.stringify(deletedPaths)}`
            );
        } finally {
            container.storageService.deleteFiles = originalDeleteFiles;
            container.storageService.upload = originalUpload;
            if (container.storageService.provider) {
                container.storageService.provider.deleteFiles = originalProviderDeleteFiles;
            }
            container.db.projects.findById = originalDbProjectsFindById;
            container.db.projects.findByUser = originalDbProjectsFindByUser;
            container.db.assets.createAsset = originalDbAssetsCreate;
            container.db.assets.findById = originalDbAssetsFindById;
            container.db.assets.deleteById = originalDbAssetsDeleteById;
            container.db.media.createMedia = originalDbMediaCreate;
            container.assetMediaService.authService.verifyAssetOwnership = originalVerifyAssetOwnership;
        }
    });

    it("ElementService wiring: elementMediaService is REQUIRED and decoupled from workflowService", () => {
        assert.ok(container.elementService, "container.elementService must exist");
        assert.equal(
            container.elementService.mediaService,
            container.elementMediaService,
            "container.elementService.mediaService must hold container.elementMediaService"
        );
        assert.equal(
            container.elementService.assetService,
            undefined,
            "container.elementService must not depend on assetService"
        );
        assert.equal(
            container.elementService.workflowService,
            undefined,
            "container.elementService must not depend on workflowService"
        );
        assert.throws(
            () => new ElementService({ db: {} }),
            (err) => err.message.includes("ElementService requires mediaService"),
            "ElementService constructor must throw if mediaService is missing"
        );
        assert.strictEqual(
            container.elementService.mediaIngestionService,
            undefined,
            "container.elementService.mediaIngestionService must be removed"
        );
        assert.throws(
            () => new ElementMediaService({
                storageService: {},
                mediaUploadService: { upload: () => {} },
            }),
            (err) => err.message.includes("ElementMediaService requires db"),
            "ElementMediaService constructor must throw if db is missing"
        );
    });

    it("CharacterService & CharacterMediaService wiring: characterMediaService is REQUIRED and decoupled from workflowService", () => {
        assert.ok(container.characterMediaService, "container.characterMediaService must exist");
        assert.ok(
            container.characterMediaService instanceof CharacterMediaService,
            "container.characterMediaService must be instance of CharacterMediaService"
        );
        assert.equal(
            container.characterMediaService.mediaUploadService,
            container.mediaUploadService,
            "characterMediaService.mediaUploadService must hold container mediaUploadService"
        );
        assert.equal(
            container.characterMediaService.assetMediaService,
            undefined,
            "characterMediaService must not depend on assetMediaService"
        );
        assert.equal(
            container.characterMediaService.workflowMediaService,
            undefined,
            "characterMediaService must not depend on workflowMediaService"
        );
        assert.equal(
            container.characterMediaService.authService,
            undefined,
            "characterMediaService must not depend on asset authService"
        );

        assert.ok(container.characterService, "container.characterService must exist");
        assert.equal(
            container.characterService.mediaService,
            container.characterMediaService,
            "container.characterService.mediaService must hold container.characterMediaService"
        );
        assert.equal(
            container.characterService.assetService,
            undefined,
            "container.characterService must not depend on assetService"
        );
        assert.equal(
            container.characterService.workflowService,
            undefined,
            "container.characterService must not depend on workflowService"
        );
        assert.throws(
            () => new CharacterService({ db: {} }),
            (err) => err.message.includes("CharacterService requires mediaService"),
            "CharacterService constructor must throw if mediaService is missing"
        );
        assert.throws(
            () => new CharacterMediaService({ db: {} }),
            (err) => err.message.includes("CharacterMediaService requires storageService"),
            "CharacterMediaService constructor must throw if required dependencies are missing"
        );
    });

    it("TrashService & AssetRepository wiring: container exposes db.assets and trashService with shared domain services and zero circular references", () => {
        assert.equal(container.db.trash, undefined, "container.db.trash must be removed (soft-delete lives on assets.deleted_at)");
        assert.ok(container.trashService instanceof TrashService, "container.trashService must be instance of TrashService");
        assert.equal(container.trashService.db, container.db, "trashService.db must hold container.db");
        assert.equal(
            container.trashService.assetService,
            container.assetService,
            "trashService.assetService must hold container.assetService"
        );
        assert.equal(
            container.trashService.elementService,
            container.elementService,
            "trashService.elementService must hold container.elementService"
        );
        assert.equal(
            container.trashService.characterService,
            container.characterService,
            "trashService.characterService must hold container.characterService"
        );
        assert.equal(container.assetService.trashService, undefined, "assetService must not depend on trashService");
        assert.equal(container.elementService.trashService, undefined, "elementService must not depend on trashService");
        assert.equal(container.characterService.trashService, undefined, "characterService must not depend on trashService");
        assert.equal(container.folderService.assetRepo, container.db.assets, "folderService.assetRepo must hold container.db.assets");
        assert.equal(container.folderService.assetService, container.assetService, "folderService.assetService must hold container.assetService");
    });

    it("Media platform wiring: container exposes MediaService & MediaWorkflowLifecycleService and drops legacy ingestion shims", () => {
        assert.ok(container.mediaService instanceof MediaService, "container.mediaService must be instance of MediaService");
        assert.equal(container.mediaService.mediaRepo, container.db.media, "mediaService.mediaRepo must hold container.db.media");
        assert.ok(
            container.mediaWorkflowLifecycleService instanceof MediaWorkflowLifecycleService,
            "container.mediaWorkflowLifecycleService must be instance of MediaWorkflowLifecycleService"
        );
        assert.equal("binaryIngestionService" in container, false, "container.binaryIngestionService must be removed");
        assert.equal("mediaIngestionService" in container, false, "container.mediaIngestionService must be removed");
        assert.equal("legacyMediaIngestAdapter" in container, false, "container.legacyMediaIngestAdapter must be removed");
        assert.strictEqual(
            container.characterService.mediaIngestionService,
            undefined,
            "container.characterService.mediaIngestionService must be removed"
        );
        assert.strictEqual(
            container.assetUploadService.binaryIngestionService,
            undefined,
            "container.assetUploadService.binaryIngestionService must be removed"
        );
    });

    it("WorkflowDispatchService & workflowAdapters wiring: container exposes workflowDispatcher cleanly and removes legacy executionEngine/jobQueueService aliases", () => {
        assert.ok(container.workflowDispatcher instanceof WorkflowDispatchService, "container.workflowDispatcher must be instance of WorkflowDispatchService");
        assert.ok(container.workflowAdapters && typeof container.workflowAdapters.completeMedia === "function", "container.workflowAdapters must expose domain adapters");
        assert.equal("executionEngine" in container, false, "container.executionEngine must be removed");
        assert.equal("jobQueueService" in container, false, "container.jobQueueService must be removed");
        assert.equal("v3Dispatcher" in container, false, "container.v3Dispatcher must be removed");
        assert.equal("useCaseService" in container, false, "container.useCaseService must be removed");
        assert.equal(
            container.generationRequestService.workflowDispatcher,
            container.workflowDispatcher,
            "generationRequestService must hold container.workflowDispatcher"
        );
        assert.equal(
            container.characterService.generationService.workflowDispatcher,
            container.workflowDispatcher,
            "characterService.generationService must hold container.workflowDispatcher"
        );
    });
});
}

// ─── Source: routeOwnershipAuditBoundary.test.js ───
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));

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
  const FOREIGN_GEN_ID    = "00000000-0000-0000-0000-000000000051";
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
    app.use("/api", apiRouter);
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
  let origProjectReadVerifyMedia;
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
  let origDbGenerationsFindOwnedById;
  let origDbGenerationsFindById;
  let origWalletService;
  let origDevAuthBypass;

  let origSupabaseFrom;
  let origSupabaseAdminFrom;

  beforeEach(() => {
    origDevAuthBypass = process.env.DEV_AUTH_BYPASS;
    process.env.DEV_AUTH_BYPASS = "false";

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

    if (projectReadService) {
      origProjectReadVerifyMedia = projectReadService._verifyMediaOwnership;
      projectReadService._verifyMediaOwnership = async () => false;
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

    if (db?.generations) {
      origDbGenerationsFindOwnedById = db.generations.findOwnedById;
      origDbGenerationsFindById = db.generations.findById;
      db.generations.findOwnedById = async () => null;
      db.generations.findById = async () => null;
    }

    origWalletService = container.walletService;
    configureBilling({
      walletService: {
        getTransactionV1: async () => {
          throw new BillingNotFoundError("Transaction not found", { code: "transaction_not_found" });
        },
      },
    });
  });

  afterEach(() => {
    process.env.DEV_AUTH_BYPASS = origDevAuthBypass;
    if (assetService?.authService) {
      if (origVerifyAsset) assetService.authService.verifyAssetOwnership = origVerifyAsset;
      if (origVerifyAssetBulk) assetService.authService.verifyAssetOwnershipBulk = origVerifyAssetBulk;
      if (origVerifyMedia) assetService.authService.verifyMediaOwnership = origVerifyMedia;
    }
    if (projectReadService && origProjectReadVerifyMedia) {
      projectReadService._verifyMediaOwnership = origProjectReadVerifyMedia;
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
    if (db?.generations) {
      if (origDbGenerationsFindOwnedById) db.generations.findOwnedById = origDbGenerationsFindOwnedById;
      if (origDbGenerationsFindById) db.generations.findById = origDbGenerationsFindById;
    }
    configureBilling({ walletService: origWalletService });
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

  it("TEST R4-24: POST /v1/characters/:id/generate-sheet for foreign character returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/characters/${FOREIGN_CHAR_ID}/generate-sheet`, {
      method: "POST",
      body: JSON.stringify({ prompt: "Hacked sheet" }),
    });
    await assertV1ForeignNotFound(res, "POST /v1/characters/:id/generate-sheet");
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

  // Generations (/v1/generations/:id/*)
  it("TEST R4-31: GET /v1/generations/:id for foreign generation returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/generations/${FOREIGN_GEN_ID}`);
    await assertV1ForeignNotFound(res, "GET /v1/generations/:id");
  });

  it("TEST R4-32: POST /v1/generations/:id/cancel for foreign generation returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/generations/${FOREIGN_GEN_ID}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    await assertV1ForeignNotFound(res, "POST /v1/generations/:id/cancel");
  });

  // Wallet (/v1/wallet/transactions/:id)
  it("TEST R4-33: GET /v1/wallet/transactions/:id for foreign transaction returns 404 not_found_error", async () => {
    const res = await reqAlice(`/v1/wallet/transactions/${FOREIGN_TX_ID}`);
    await assertV1ForeignNotFound(res, "GET /v1/wallet/transactions/:id");
  });

  // ── PART 1B: Retired Phase-1 & Phase-2 Legacy Routes Return 404 ──

  it("TEST R4-RETIRED: Retired Phase-1 and Phase-2 legacy /api/* business routes return 404", async () => {
    const retiredRequests = [
      { method: "GET", path: `/api/workflows/project-data/${FOREIGN_PROJ_ID}` },
      { method: "GET", path: `/api/v2/elements/${FOREIGN_ELEM_ID}` },
      { method: "POST", path: "/api/workspace/bulk-delete", body: JSON.stringify({ asset_ids: [FOREIGN_ASSET_ID] }) },
      { method: "GET", path: "/api/auth/wallet/balance" },
      { method: "POST", path: "/api/assets/upload", body: JSON.stringify({}) },
      { method: "POST", path: "/api/characters/create", body: JSON.stringify({ project_id: FOREIGN_PROJ_ID, name: "Legacy" }) },
      { method: "POST", path: "/api/images/generated", body: JSON.stringify({ prompt: "test" }) },
      { method: "POST", path: "/api/video/generated", body: JSON.stringify({ prompt: "test" }) },
      { method: "GET", path: "/api/models" },
      { method: "GET", path: "/api/wallet/balance" },
      { method: "GET", path: "/api/wallet/price" },
      { method: "GET", path: "/api/payments/packages" },
    ];

    for (const reqSpec of retiredRequests) {
      const res = await reqAlice(reqSpec.path, {
        method: reqSpec.method,
        ...(reqSpec.body ? { body: reqSpec.body } : {}),
      });
      assert.equal(
        res.status,
        404,
        `Retired legacy route ${reqSpec.method} ${reqSpec.path} must return 404, got ${res.status}`
      );
    }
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
      "POST /v1/characters/:id/generate-sheet",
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
      "GET /v1/generations/:id",
      "POST /v1/generations/:id/cancel",
      "DELETE /v1/media/:id",
      "GET /v1/media/:id",
      "DELETE /v1/projects/:id",
      "GET /v1/projects/:id",
      "PATCH /v1/projects/:id",
      "DELETE /v1/trash/:asset_id",
      "POST /v1/trash/:asset_id/restore",
      "GET /v1/wallet/transactions/:id",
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
});
}
