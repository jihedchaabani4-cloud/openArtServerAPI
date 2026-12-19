import { describe, it, beforeEach, before, after } from "node:test";
import assert from "node:assert/strict";
import { FolderService, FolderError, FolderRepository } from "#workspace/tools";
import { indexById, indexChildren, getAncestorIds, getDepth, getSubtreeHeight, collectDescendantIds, wouldCreateCycle, wouldExceedDepth, depthForNewChild } from "../../../src/systems/workspace/internal/folders/services/folderTree.js";
import { MediaConflictError, AssetRepository } from "#workspace/tools";
import { assetsRouter } from "#workspace/api";
import { foldersRouter, projectsRouter } from "#workspace/api";
import { v1ErrorHandler, v1NotFoundHandler } from "../../../src/api/v1/middleware/v1ErrorHandler.js";
import { encodeCursor } from "#shared";
import express from "express";
import http from "node:http";
import { db, folderService, assetService } from "../../../src/container.js";
import { supabase } from "#shared/db/supabase.js";
import { setLimiterForTest, resetLimitersForTest } from "../../../src/systems/identity/internal/middleware/rateLimit.js";
import { redisConnection, workerRedisConnection, rateLimitRedisConnection } from "#shared/redis";

// ─── Source: folderTree.test.js ───
{
describe("folderTree - pure tree logic (Task F-T1)", () => {
  // Setup standard dataset from section 7.4:
  // A (root), B (child of A), C (child of B), D (root)
  const sampleFolders = [
    { id: "A", parentId: null, name: "Folder A" },
    { id: "B", parentId: "A", name: "Folder B" },
    { id: "C", parentId: "B", name: "Folder C" },
    { id: "D", parentId: null, name: "Folder D" },
  ];

  const byId = indexById(sampleFolders);
  const children = indexChildren(sampleFolders);

  describe("indexById and indexChildren", () => {
    it("indexes folders by their ID", () => {
      assert.equal(byId.size, 4);
      assert.equal(byId.get("A").name, "Folder A");
      assert.equal(byId.get("C").parentId, "B");
    });

    it("indexes children by parentId with null as root key", () => {
      const roots = children.get(null);
      assert.equal(roots.length, 2);
      assert.deepEqual(roots.map((f) => f.id).sort(), ["A", "D"]);

      const aChildren = children.get("A");
      assert.equal(aChildren.length, 1);
      assert.equal(aChildren[0].id, "B");

      const bChildren = children.get("B");
      assert.equal(bChildren.length, 1);
      assert.equal(bChildren[0].id, "C");

      assert.equal(children.has("C"), false);
    });
  });

  describe("getDepth", () => {
    it("returns expected depths from test vector: A=1, B=2, C=3, D=1", () => {
      assert.equal(getDepth(byId, "A"), 1);
      assert.equal(getDepth(byId, "B"), 2);
      assert.equal(getDepth(byId, "C"), 3);
      assert.equal(getDepth(byId, "D"), 1);
    });

    it("returns 0 for non-existent folder id", () => {
      assert.equal(getDepth(byId, "UNKNOWN"), 0);
    });
  });

  describe("getSubtreeHeight", () => {
    it("returns expected subtree heights from test vector: A=3, B=2, C=1, D=1", () => {
      assert.equal(getSubtreeHeight(children, "A"), 3);
      assert.equal(getSubtreeHeight(children, "B"), 2);
      assert.equal(getSubtreeHeight(children, "C"), 1);
      assert.equal(getSubtreeHeight(children, "D"), 1);
    });

    it("returns 1 for a leaf or non-existent parent in children map", () => {
      assert.equal(getSubtreeHeight(children, "UNKNOWN"), 1);
    });
  });

  describe("getAncestorIds", () => {
    it("returns [B, A] for folder C", () => {
      assert.deepEqual(getAncestorIds(byId, "C"), ["B", "A"]);
    });

    it("returns [A] for folder B", () => {
      assert.deepEqual(getAncestorIds(byId, "B"), ["A"]);
    });

    it("returns [] for root folders A and D", () => {
      assert.deepEqual(getAncestorIds(byId, "A"), []);
      assert.deepEqual(getAncestorIds(byId, "D"), []);
    });

    it("throws an error when a cycle is detected in stored data", () => {
      // Data with loop: X parent is Y, Y parent is X
      const cyclicFolders = [
        { id: "X", parentId: "Y" },
        { id: "Y", parentId: "X" },
      ];
      const cyclicById = indexById(cyclicFolders);
      assert.throws(
        () => getAncestorIds(cyclicById, "X"),
        /cycle detected in stored data/i
      );
    });
  });

  describe("collectDescendantIds", () => {
    it("returns {A, B, C} for folder A", () => {
      const descendants = collectDescendantIds(children, "A");
      assert.deepEqual(Array.from(descendants).sort(), ["A", "B", "C"]);
    });

    it("returns {D} for folder D (leaf root)", () => {
      const descendants = collectDescendantIds(children, "D");
      assert.deepEqual(Array.from(descendants), ["D"]);
    });

    it("returns {C} for folder C (leaf)", () => {
      const descendants = collectDescendantIds(children, "C");
      assert.deepEqual(Array.from(descendants), ["C"]);
    });
  });

  describe("wouldCreateCycle", () => {
    it("wouldCreateCycle(moving=A, newParent=C) -> true", () => {
      assert.equal(wouldCreateCycle(byId, "A", "C"), true);
    });

    it("wouldCreateCycle(moving=A, newParent=B) -> true", () => {
      assert.equal(wouldCreateCycle(byId, "A", "B"), true);
    });

    it("wouldCreateCycle(moving=A, newParent=A) -> true (cannot parent to itself)", () => {
      assert.equal(wouldCreateCycle(byId, "A", "A"), true);
    });

    it("wouldCreateCycle(moving=A, newParent=D) -> false", () => {
      assert.equal(wouldCreateCycle(byId, "A", "D"), false);
    });

    it("wouldCreateCycle(moving=C, newParent=A) -> false (moving C under A is valid)", () => {
      assert.equal(wouldCreateCycle(byId, "C", "A"), false);
    });

    it("wouldCreateCycle(moving=B, newParent=null) -> false (moving to root is valid)", () => {
      assert.equal(wouldCreateCycle(byId, "B", null), false);
    });
  });

  describe("wouldExceedDepth", () => {
    it("wouldExceedDepth(moving=D, newParent=C, max=3) -> true (3 + 1 > 3)", () => {
      assert.equal(wouldExceedDepth(byId, children, "D", "C", 3), true);
    });

    it("wouldExceedDepth(moving=D, newParent=B, max=3) -> false (2 + 1 = 3)", () => {
      assert.equal(wouldExceedDepth(byId, children, "D", "B", 3), false);
    });

    it("wouldExceedDepth(moving=A, newParent=D, max=3) -> true (1 + 3 > 3)", () => {
      assert.equal(wouldExceedDepth(byId, children, "A", "D", 3), true);
    });

    it("wouldExceedDepth(moving=A, newParent=null, max=3) -> false (0 + 3 = 3)", () => {
      assert.equal(wouldExceedDepth(byId, children, "A", null, 3), false);
    });
  });

  describe("depthForNewChild", () => {
    it("returns 1 when parentId is null (new root folder)", () => {
      assert.equal(depthForNewChild(byId, null), 1);
    });

    it("returns parentDepth + 1 for existing parent", () => {
      assert.equal(depthForNewChild(byId, "A"), 2);
      assert.equal(depthForNewChild(byId, "B"), 3);
      assert.equal(depthForNewChild(byId, "C"), 4);
    });
  });
});
}

// ─── Source: folderService.test.js ───
{
describe("FolderService Business Rules & Error Scenarios (Task F-T4)", () => {
  let foldersInDb;
  let workflowsInDb;
  let mockRepo;
  let service;

  beforeEach(() => {
    foldersInDb = [
      {
        id: "f-root-1",
        project_id: "proj-1",
        user_id: "user-1",
        parent_id: null,
        name: "Scene 1",
        position: 0,
        created_at: "2026-10-07T10:00:00.000Z",
        updated_at: "2026-10-07T10:00:00.000Z",
      },
      {
        id: "f-child-1",
        project_id: "proj-1",
        user_id: "user-1",
        parent_id: "f-root-1",
        name: "Shots",
        position: 0,
        created_at: "2026-10-07T10:00:00.000Z",
        updated_at: "2026-10-07T10:00:00.000Z",
      },
      {
        id: "f-leaf-1",
        project_id: "proj-1",
        user_id: "user-1",
        parent_id: "f-child-1",
        name: "Closeups",
        position: 0,
        created_at: "2026-10-07T10:00:00.000Z",
        updated_at: "2026-10-07T10:00:00.000Z",
      },
      {
        id: "f-root-2",
        project_id: "proj-1",
        user_id: "user-1",
        parent_id: null,
        name: "Audio",
        position: 1,
        created_at: "2026-10-07T10:00:00.000Z",
        updated_at: "2026-10-07T10:00:00.000Z",
      },
    ];

    workflowsInDb = [
      { id: "wf-1", folder_id: "f-root-1", project_id: "proj-1" },
      { id: "wf-2", folder_id: "f-root-1", project_id: "proj-1" },
      { id: "wf-3", folder_id: "f-child-1", project_id: "proj-1" },
    ];

    mockRepo = {
      listByProject: async (projectId, userId) => {
        return foldersInDb.filter((f) => f.project_id === projectId && f.user_id === userId);
      },
      findOwned: async (folderId, userId) => {
        return foldersInDb.find((f) => f.id === folderId && f.user_id === userId) || null;
      },
      findOwnedInProject: async (folderId, projectId, userId) => {
        return (
          foldersInDb.find(
            (f) => f.id === folderId && f.project_id === projectId && f.user_id === userId
          ) || null
        );
      },
      countByProject: async (projectId, userId) => {
        return foldersInDb.filter((f) => f.project_id === projectId && f.user_id === userId).length;
      },
      create: async ({ projectId, userId, parentId, name, color, description, position }) => {
        const newFolder = {
          id: `f-${Date.now()}-${Math.random()}`,
          project_id: projectId,
          user_id: userId,
          parent_id: parentId || null,
          name,
          color: color || null,
          description: description || null,
          position,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        foldersInDb.push(newFolder);
        return newFolder;
      },
      updateOwned: async (folderId, userId, patch) => {
        const folder = foldersInDb.find((f) => f.id === folderId && f.user_id === userId);
        if (!folder) return null;
        if (patch.name !== undefined) folder.name = patch.name;
        if (patch.color !== undefined) folder.color = patch.color;
        if (patch.description !== undefined) folder.description = patch.description;
        if (patch.parentId !== undefined) folder.parent_id = patch.parentId;
        if (patch.parent_id !== undefined) folder.parent_id = patch.parent_id;
        if (patch.position !== undefined) folder.position = patch.position;
        folder.updated_at = new Date().toISOString();
        return folder;
      },
      deleteOwned: async (folderId, userId) => {
        const idx = foldersInDb.findIndex((f) => f.id === folderId && f.user_id === userId);
        if (idx === -1) return false;
        foldersInDb.splice(idx, 1);
        return true;
      },
      countAssetsByFolder: async (projectId, userId) => {
        const map = {};
        for (const wf of workflowsInDb) {
          if (wf.folder_id) {
            map[wf.folder_id] = (map[wf.folder_id] || 0) + 1;
          }
        }
        return map;
      },
      countChildren: async (folderId, userId) => {
        return foldersInDb.filter((f) => f.parent_id === folderId && f.user_id === userId).length;
      },
      countAssetsIn: async (folderId, userId) => {
        return workflowsInDb.filter((wf) => wf.folder_id === folderId).length;
      },
    };

    service = new FolderService({
      folderRepo: mockRepo,
      maxDepth: 3,
      maxFoldersPerProject: 5,
    });
  });

  describe("Error Table Validations", () => {
    it("throws FOLDER_NAME_INVALID for empty or whitespace-only name", async () => {
      await assert.rejects(
        async () => {
          await service.create({ projectId: "proj-1", userId: "user-1", name: "   " });
        },
        (err) => {
          assert(err instanceof FolderError);
          assert.equal(err.errorCode, "FOLDER_NAME_INVALID");
          assert.equal(err.statusCode, 400);
          return true;
        }
      );
    });

    it("throws FOLDER_NAME_INVALID for names longer than 100 characters", async () => {
      const longName = "A".repeat(101);
      await assert.rejects(
        async () => {
          await service.create({ projectId: "proj-1", userId: "user-1", name: longName });
        },
        (err) => {
          assert.equal(err.errorCode, "FOLDER_NAME_INVALID");
          assert.equal(err.statusCode, 400);
          return true;
        }
      );
    });

    it("throws FOLDER_NAME_TAKEN when sibling name already exists in same parent (case-insensitive)", async () => {
      await assert.rejects(
        async () => {
          await service.create({
            projectId: "proj-1",
            userId: "user-1",
            parentId: null,
            name: "scene 1", // Matches "Scene 1" case-insensitively
          });
        },
        (err) => {
          assert.equal(err.errorCode, "FOLDER_NAME_TAKEN");
          assert.equal(err.statusCode, 409);
          return true;
        }
      );
    });

    it("throws FOLDER_CYCLE when moving folder into itself or its descendant", async () => {
      await assert.rejects(
        async () => {
          // Move f-root-1 under its child f-child-1
          await service.update({
            folderId: "f-root-1",
            userId: "user-1",
            patch: { parentId: "f-child-1" },
          });
        },
        (err) => {
          assert.equal(err.errorCode, "FOLDER_CYCLE");
          assert.equal(err.statusCode, 400);
          return true;
        }
      );
    });

    it("throws FOLDER_DEPTH_EXCEEDED when creating a folder exceeding maxDepth", async () => {
      // Current tree: f-root-1 (1) -> f-child-1 (2) -> f-leaf-1 (3). Max depth is 3.
      await assert.rejects(
        async () => {
          await service.create({
            projectId: "proj-1",
            userId: "user-1",
            parentId: "f-leaf-1",
            name: "Exceeds Depth",
          });
        },
        (err) => {
          assert.equal(err.errorCode, "FOLDER_DEPTH_EXCEEDED");
          assert.equal(err.statusCode, 400);
          return true;
        }
      );
    });

    it("throws FOLDER_LIMIT_REACHED when project reaches maxFoldersPerProject", async () => {
      // Add one more to reach limit (5)
      foldersInDb.push({
        id: "f-extra",
        project_id: "proj-1",
        user_id: "user-1",
        parent_id: null,
        name: "Extra",
        position: 4,
      });

      await assert.rejects(
        async () => {
          await service.create({
            projectId: "proj-1",
            userId: "user-1",
            name: "Beyond Limit",
          });
        },
        (err) => {
          assert.equal(err.errorCode, "FOLDER_LIMIT_REACHED");
          assert.equal(err.statusCode, 400);
          return true;
        }
      );
    });

    it("moves nested folder tree workflows to Trash, unlinks folder_id, and deletes folders deepest-first", async () => {
      const callOrder = [];
      const trashRows = new Map();
      const deletedFolderIds = [];

      const trackingFolderRepo = {
        ...mockRepo,
        deleteOwned: async (folderId, userId) => {
          callOrder.push(`deleteFolder:${folderId}`);
          deletedFolderIds.push(folderId);
          return mockRepo.deleteOwned(folderId, userId);
        },
      };

      service = new FolderService({
        folderRepo: trackingFolderRepo,
        maxDepth: 3,
        maxFoldersPerProject: 5,
        trashRepo: {
          insertManyIfAbsent: async ({ workflowIds, userId, deletedBy }) => {
            callOrder.push(`trash:${workflowIds.slice().sort().join(",")}`);
            const inserted = [];
            for (const workflowId of workflowIds) {
              if (!trashRows.has(workflowId)) {
                const row = {
                  workflow_id: workflowId,
                  user_id: userId,
                  deleted_by: deletedBy,
                  deleted_at: "2026-11-21T00:00:00.000Z",
                };
                trashRows.set(workflowId, row);
                inserted.push(row);
              }
            }
            return inserted;
          },
        },
        assetService: {
          listOwnedAssetIdsInFolders: async ({ folderIds, projectId }) => {
            callOrder.push("listOwnedWorkflows");
            return workflowsInDb
              .filter((wf) => folderIds.includes(wf.folder_id) && wf.project_id === projectId)
              .map((wf) => wf.id);
          },
          unlinkAssetsFromFolders: async ({ assetIds, folderIds, projectId }) => {
            callOrder.push(`unlink:${assetIds.slice().sort().join(",")}`);
            const unlinked = [];
            for (const wf of workflowsInDb) {
              if (
                assetIds.includes(wf.id) &&
                folderIds.includes(wf.folder_id) &&
                wf.project_id === projectId
              ) {
                wf.folder_id = null;
                unlinked.push(wf.id);
              }
            }
            return { asset_ids: unlinked, workflow_ids: unlinked, count: unlinked.length };
          },
        },
      });

      const res = await service.remove({ folderId: "f-root-1", userId: "user-1" });
      assert.equal(res, true);

      // Folders deleted deepest-first, sibling folder untouched
      assert.deepEqual(deletedFolderIds, ["f-leaf-1", "f-child-1", "f-root-1"]);
      assert.equal(foldersInDb.some((f) => f.id === "f-root-1"), false);
      assert.equal(foldersInDb.some((f) => f.id === "f-child-1"), false);
      assert.equal(foldersInDb.some((f) => f.id === "f-leaf-1"), false);
      assert.equal(foldersInDb.some((f) => f.id === "f-root-2"), true);

      // Workflows preserved (NOT permanently deleted), trashed, and unlinked to project root
      assert.deepEqual(workflowsInDb.map((w) => w.id).sort(), ["wf-1", "wf-2", "wf-3"]);
      assert.equal(workflowsInDb.every((w) => w.folder_id === null), true);
      assert.deepEqual([...trashRows.keys()].sort(), ["wf-1", "wf-2", "wf-3"]);

      // Strict ordering: verify ownership -> insert into trash -> clear folder_id -> delete folders deepest-first
      assert.deepEqual(callOrder, [
        "listOwnedWorkflows",
        "trash:wf-1,wf-2,wf-3",
        "unlink:wf-1,wf-2,wf-3",
        "deleteFolder:f-leaf-1",
        "deleteFolder:f-child-1",
        "deleteFolder:f-root-1",
      ]);
    });

    it("preserves already-trashed workflows (original deleted_at intact), unlinks folder_id, and deletes folder", async () => {
      const originalDeletedAt = "2026-10-01T12:00:00.000Z";
      const trashRows = new Map([
        [
          "wf-1",
          {
            workflow_id: "wf-1",
            user_id: "user-1",
            deleted_by: "user-1",
            deleted_at: originalDeletedAt,
          },
        ],
      ]);
      let permanentDeleteCalled = false;

      service = new FolderService({
        folderRepo: mockRepo,
        maxDepth: 3,
        maxFoldersPerProject: 5,
        trashRepo: {
          insertManyIfAbsent: async ({ workflowIds, userId, deletedBy }) => {
            const inserted = [];
            for (const workflowId of workflowIds) {
              if (!trashRows.has(workflowId)) {
                const row = {
                  workflow_id: workflowId,
                  user_id: userId,
                  deleted_by: deletedBy,
                  deleted_at: "2026-11-21T00:00:00.000Z",
                };
                trashRows.set(workflowId, row);
                inserted.push(row);
              }
            }
            return inserted;
          },
        },
        assetService: {
          deleteAsset: async () => {
            permanentDeleteCalled = true;
          },
          listOwnedAssetIdsInFolders: async ({ folderIds, projectId }) =>
            workflowsInDb
              .filter((wf) => folderIds.includes(wf.folder_id) && wf.project_id === projectId)
              .map((wf) => wf.id),
          unlinkAssetsFromFolders: async ({ assetIds, folderIds, projectId }) => {
            for (const wf of workflowsInDb) {
              if (
                assetIds.includes(wf.id) &&
                folderIds.includes(wf.folder_id) &&
                wf.project_id === projectId
              ) {
                wf.folder_id = null;
              }
            }
            return { asset_ids: assetIds, workflow_ids: assetIds, count: assetIds.length };
          },
        },
      });

      const res = await service.remove({ folderId: "f-root-1", userId: "user-1" });
      assert.equal(res, true);
      assert.equal(permanentDeleteCalled, false);
      assert.equal(trashRows.get("wf-1").deleted_at, originalDeletedAt);
      assert.equal(trashRows.has("wf-2"), true);
      assert.equal(trashRows.has("wf-3"), true);
      assert.equal(workflowsInDb.every((w) => w.folder_id === null), true);
      assert.equal(workflowsInDb.length, 3);
    });

    it("deletes empty folder and nested empty subfolders directly with zero trash inserts", async () => {
      foldersInDb.push({
        id: "f-root-2-child",
        project_id: "proj-1",
        user_id: "user-1",
        parent_id: "f-root-2",
        name: "Empty Sub",
        position: 0,
      });

      let trashInsertCalls = 0;
      let unlinkCalls = 0;
      const deletedOrder = [];

      service = new FolderService({
        folderRepo: {
          ...mockRepo,
          deleteOwned: async (folderId, userId) => {
            deletedOrder.push(folderId);
            return mockRepo.deleteOwned(folderId, userId);
          },
        },
        trashRepo: {
          insertManyIfAbsent: async () => {
            trashInsertCalls += 1;
            return [];
          },
        },
        assetService: {
          listOwnedAssetIdsInFolders: async ({ folderIds, projectId }) =>
            workflowsInDb
              .filter((wf) => folderIds.includes(wf.folder_id) && wf.project_id === projectId)
              .map((wf) => wf.id),
          unlinkAssetsFromFolders: async () => {
            unlinkCalls += 1;
            return { asset_ids: [], workflow_ids: [], count: 0 };
          },
        },
      });

      const res = await service.remove({ folderId: "f-root-2", userId: "user-1" });
      assert.equal(res, true);
      assert.equal(trashInsertCalls, 0);
      assert.equal(unlinkCalls, 0);
      assert.deepEqual(deletedOrder, ["f-root-2-child", "f-root-2"]);
    });

    it("aborts without deleting folders if ownership verification, trash insert, or unlinking fails", async () => {
      // Case A: Ownership verification fails before any mutation
      let trashCalls = 0;
      let unlinkCalls = 0;
      let deleteCalls = 0;

      const makeGuardedFolderRepo = () => ({
        ...mockRepo,
        deleteOwned: async (folderId, userId) => {
          deleteCalls += 1;
          return mockRepo.deleteOwned(folderId, userId);
        },
      });

      const authFailService = new FolderService({
        folderRepo: makeGuardedFolderRepo(),
        trashRepo: {
          insertManyIfAbsent: async () => {
            trashCalls += 1;
            return [];
          },
        },
        assetService: {
          listOwnedAssetIdsInFolders: async () => {
            const err = new Error("Workflow not found");
            err.statusCode = 404;
            err.errorCode = "NOT_FOUND";
            throw err;
          },
          unlinkAssetsFromFolders: async () => {
            unlinkCalls += 1;
          },
        },
      });

      await assert.rejects(
        () => authFailService.remove({ folderId: "f-root-1", userId: "user-1" }),
        { statusCode: 404 }
      );
      assert.equal(trashCalls, 0);
      assert.equal(unlinkCalls, 0);
      assert.equal(deleteCalls, 0);
      assert.equal(foldersInDb.some((f) => f.id === "f-root-1"), true);

      // Case B: Trash insertion fails -> no unlink, no folder delete
      const trashFailService = new FolderService({
        folderRepo: makeGuardedFolderRepo(),
        trashRepo: {
          insertManyIfAbsent: async () => {
            throw new Error("DB trash insert failed");
          },
        },
        assetService: {
          listOwnedAssetIdsInFolders: async () => ["wf-1", "wf-2", "wf-3"],
          unlinkAssetsFromFolders: async () => {
            unlinkCalls += 1;
          },
        },
      });

      await assert.rejects(
        () => trashFailService.remove({ folderId: "f-root-1", userId: "user-1" }),
        /DB trash insert failed/
      );
      assert.equal(unlinkCalls, 0);
      assert.equal(deleteCalls, 0);
      assert.equal(workflowsInDb.find((w) => w.id === "wf-1").folder_id, "f-root-1");
      assert.equal(foldersInDb.some((f) => f.id === "f-root-1"), true);

      // Case C: Clearing folder_id fails -> no folder delete
      const unlinkFailService = new FolderService({
        folderRepo: makeGuardedFolderRepo(),
        trashRepo: {
          insertManyIfAbsent: async () => [{ workflow_id: "wf-1" }],
        },
        assetService: {
          listOwnedAssetIdsInFolders: async () => ["wf-1", "wf-2", "wf-3"],
          unlinkAssetsFromFolders: async () => {
            throw new Error("DB unlink failed");
          },
        },
      });

      await assert.rejects(
        () => unlinkFailService.remove({ folderId: "f-root-1", userId: "user-1" }),
        /DB unlink failed/
      );
      assert.equal(deleteCalls, 0);
      assert.equal(foldersInDb.some((f) => f.id === "f-root-1"), true);
      assert.equal(foldersInDb.some((f) => f.id === "f-leaf-1"), true);
    });

    it("rejects folder deletion with 409 MEDIA_PROCESSING and zero mutations when any workflow in subtree has processing or pending media", async () => {
      let trashCalls = 0;
      let unlinkCalls = 0;
      let deleteWfCalls = 0;
      let deleteFolderCalls = 0;

      const mediaStatusService = new FolderService({
        folderRepo: {
          ...mockRepo,
          deleteOwned: async (folderId, userId) => {
            deleteFolderCalls += 1;
            return mockRepo.deleteOwned(folderId, userId);
          },
        },
        trashRepo: {
          insertManyIfAbsent: async () => {
            trashCalls += 1;
            return [];
          },
        },
        assetMediaRepo: {
          findMediaStatusesByAssetIds: async () =>
            new Map([
              ["wf-1", [{ id: "m-1", status: "completed", url: "https://cdn/1.png" }]],
              ["wf-2", [{ id: "m-2", status: "failed", url: null }]],
              ["wf-3", [{ id: "m-3", status: "processing", url: null }]],
            ]),
        },
        assetService: {
          listOwnedAssetIdsInFolders: async ({ folderIds, projectId }) =>
            workflowsInDb
              .filter((wf) => folderIds.includes(wf.folder_id) && wf.project_id === projectId)
              .map((wf) => wf.id),
          unlinkAssetsFromFolders: async () => {
            unlinkCalls += 1;
            return { asset_ids: [], workflow_ids: [], count: 0 };
          },
          deleteAsset: async () => {
            deleteWfCalls += 1;
          },
        },
      });

      await assert.rejects(
        () => mediaStatusService.remove({ folderId: "f-root-1", userId: "user-1" }),
        (err) => {
          assert.ok(err instanceof MediaConflictError);
          assert.equal(err.statusCode, 409);
          assert.equal(err.errorCode, "MEDIA_PROCESSING");
          return true;
        }
      );

      assert.equal(trashCalls, 0);
      assert.equal(unlinkCalls, 0);
      assert.equal(deleteWfCalls, 0);
      assert.equal(deleteFolderCalls, 0);
      assert.equal(foldersInDb.some((f) => f.id === "f-root-1"), true);
      assert.equal(workflowsInDb.find((w) => w.id === "wf-3").folder_id, "f-child-1");
    });

    it("hard-deletes failed-only workflows directly (never trashing them) while trashing completed and mixed (failed + completed) workflows during folder deletion", async () => {
      const trashedIds = [];
      const unlinkedIds = [];
      const hardDeletedIds = [];
      const deletedFolderIds = [];

      const mixedFolderService = new FolderService({
        folderRepo: {
          ...mockRepo,
          deleteOwned: async (folderId, userId) => {
            deletedFolderIds.push(folderId);
            return mockRepo.deleteOwned(folderId, userId);
          },
        },
        trashRepo: {
          insertManyIfAbsent: async ({ workflowIds }) => {
            trashedIds.push(...workflowIds);
            return workflowIds.map((id) => ({ workflow_id: id }));
          },
        },
        assetMediaRepo: {
          findMediaStatusesByAssetIds: async () =>
            new Map([
              ["wf-1", [{ id: "m-1", status: "completed", url: "https://cdn/1.png" }]],
              ["wf-2", [{ id: "m-2", status: "failed", url: null }]],
              [
                "wf-3",
                [
                  { id: "m-3a", status: "failed", url: null },
                  { id: "m-3b", status: "success", url: "https://cdn/3.png" },
                ],
              ],
            ]),
        },
        assetService: {
          listOwnedAssetIdsInFolders: async ({ folderIds, projectId }) =>
            workflowsInDb
              .filter((wf) => folderIds.includes(wf.folder_id) && wf.project_id === projectId)
              .map((wf) => wf.id),
          unlinkAssetsFromFolders: async ({ assetIds }) => {
            unlinkedIds.push(...assetIds);
            for (const wf of workflowsInDb) {
              if (assetIds.includes(wf.id)) wf.folder_id = null;
            }
            return { asset_ids: assetIds, workflow_ids: assetIds, count: assetIds.length };
          },
          deleteAsset: async ({ assetId }) => {
            hardDeletedIds.push(assetId);
            const idx = workflowsInDb.findIndex((w) => w.id === assetId);
            if (idx !== -1) workflowsInDb.splice(idx, 1);
            return { assetId, workflowId: assetId, deletedMediaCount: 1 };
          },
        },
      });

      const ok = await mixedFolderService.remove({ folderId: "f-root-1", userId: "user-1" });
      assert.equal(ok, true);
      assert.deepEqual(trashedIds.slice().sort(), ["wf-1", "wf-3"], "Completed and mixed workflows must be trashed, NOT failed-only wf-2");
      assert.deepEqual(unlinkedIds.slice().sort(), ["wf-1", "wf-3"]);
      assert.deepEqual(hardDeletedIds, ["wf-2"], "Failed-only wf-2 must be directly hard-deleted");
      assert.deepEqual(deletedFolderIds, ["f-leaf-1", "f-child-1", "f-root-1"]);
    });

    it("delegates failed-only character/element workflows inside a deleted folder to permanentDeleteWorkflow (canonical owner cleanup, zero orphan sidecars)", async () => {
      const characters = [{ id: "char-1", workflow_id: "wf-2" }];
      const elements = [{ id: "elem-1", workflow_id: "wf-3" }];
      const ownerDeletes = [];
      let rawDeleteWorkflowCalls = 0;
      const trashedIds = [];

      const ownerAwareService = new FolderService({
        folderRepo: mockRepo,
        trashRepo: {
          insertManyIfAbsent: async ({ workflowIds }) => {
            trashedIds.push(...workflowIds);
            return workflowIds.map((id) => ({ workflow_id: id }));
          },
        },
        assetMediaRepo: {
          findMediaStatusesByAssetIds: async () =>
            new Map([
              ["wf-1", [{ id: "m-1", status: "completed", url: "https://cdn/1.png" }]],
              ["wf-2", [{ id: "m-2", status: "failed", url: null }]],
              ["wf-3", [{ id: "m-3", status: "failed", url: null }]],
            ]),
        },
        assetService: {
          listOwnedAssetIdsInFolders: async ({ folderIds, projectId }) =>
            workflowsInDb
              .filter((wf) => folderIds.includes(wf.folder_id) && wf.project_id === projectId)
              .map((wf) => wf.id),
          unlinkAssetsFromFolders: async ({ assetIds }) => {
            for (const wf of workflowsInDb) {
              if (assetIds.includes(wf.id)) wf.folder_id = null;
            }
            return { asset_ids: assetIds, workflow_ids: assetIds, count: assetIds.length };
          },
          deleteAsset: async () => {
            rawDeleteWorkflowCalls += 1;
          },
        },
        permanentDeleteWorkflow: async ({ workflowId, userId }) => {
          ownerDeletes.push({ workflowId, userId });
          const cIdx = characters.findIndex((c) => c.workflow_id === workflowId);
          if (cIdx !== -1) characters.splice(cIdx, 1);
          const eIdx = elements.findIndex((e) => e.workflow_id === workflowId);
          if (eIdx !== -1) elements.splice(eIdx, 1);
          const wIdx = workflowsInDb.findIndex((w) => w.id === workflowId);
          if (wIdx !== -1) workflowsInDb.splice(wIdx, 1);
        },
      });

      const ok = await ownerAwareService.remove({ folderId: "f-root-1", userId: "user-1" });
      assert.equal(ok, true);
      assert.equal(rawDeleteWorkflowCalls, 0, "Must use owner-aware permanentDeleteWorkflow instead of bare workflowService.deleteWorkflow");
      assert.deepEqual(ownerDeletes.map((d) => d.workflowId).sort(), ["wf-2", "wf-3"]);
      assert.equal(characters.length, 0, "Character sidecar row must be cleaned up (no orphan)");
      assert.equal(elements.length, 0, "Element sidecar row must be cleaned up (no orphan)");
      assert.deepEqual(trashedIds, ["wf-1"]);
      assert.equal(foldersInDb.some((f) => f.id === "f-root-1"), false);
    });

    it("checks failed-only delete capability upfront before any trash or unlink mutations (pre-flight atomicity)", async () => {
      let trashCalls = 0;
      let unlinkCalls = 0;
      let deleteFolderCalls = 0;

      const missingDeleteService = new FolderService({
        folderRepo: {
          ...mockRepo,
          deleteOwned: async () => {
            deleteFolderCalls += 1;
            return true;
          },
        },
        trashRepo: {
          insertManyIfAbsent: async () => {
            trashCalls += 1;
            return [];
          },
        },
        assetMediaRepo: {
          findMediaStatusesByAssetIds: async () =>
            new Map([
              ["wf-1", [{ id: "m-1", status: "completed", url: "https://cdn/1.png" }]],
              ["wf-2", [{ id: "m-2", status: "failed", url: null }]],
              ["wf-3", [{ id: "m-3", status: "completed", url: "https://cdn/3.png" }]],
            ]),
        },
        assetService: {
          listOwnedAssetIdsInFolders: async ({ folderIds, projectId }) =>
            workflowsInDb
              .filter((wf) => folderIds.includes(wf.folder_id) && wf.project_id === projectId)
              .map((wf) => wf.id),
          unlinkAssetsFromFolders: async () => {
            unlinkCalls += 1;
            return { asset_ids: [], workflow_ids: [], count: 0 };
          },
        },
      });

      await assert.rejects(
        () => missingDeleteService.remove({ folderId: "f-root-1", userId: "user-1" }),
        (err) => err.statusCode === 500 && err.errorCode === "WORKFLOW_DELETE_UNAVAILABLE"
      );
      assert.equal(trashCalls, 0, "Zero trash writes when pre-flight fails");
      assert.equal(unlinkCalls, 0, "Zero unlinks when pre-flight fails");
      assert.equal(deleteFolderCalls, 0, "Zero folder deletes when pre-flight fails");
      assert.equal(workflowsInDb.find((w) => w.id === "wf-1").folder_id, "f-root-1");
    });

    it("throws NOT_FOUND when updating or removing an unknown or foreign folder", async () => {
      await assert.rejects(
        async () => {
          await service.update({
            folderId: "f-root-1",
            userId: "user-B", // foreign user
            patch: { name: "Hijacked" },
          });
        },
        (err) => {
          assert.equal(err.errorCode, "NOT_FOUND");
          assert.equal(err.statusCode, 404);
          return true;
        }
      );

      await assert.rejects(
        async () => {
          await service.remove({ folderId: "unknown-id", userId: "user-1" });
        },
        (err) => {
          assert.equal(err.errorCode, "NOT_FOUND");
          assert.equal(err.statusCode, 404);
          return true;
        }
      );
    });
  });

  describe("Happy Path Operations", () => {
    it("list returns flat folder list with asset counts", async () => {
      const res = await service.list({ projectId: "proj-1", userId: "user-1" });
      assert(Array.isArray(res.items));
      assert.equal(res.items.length, 4);

      const root1 = res.items.find((f) => f.id === "f-root-1");
      assert.equal(root1.asset_count, 2);

      const audio = res.items.find((f) => f.id === "f-root-2");
      assert.equal(audio.asset_count, 0);
    });

    it("create succeeds and assigns position = largest sibling position + 1", async () => {
      const created = await service.create({
        projectId: "proj-1",
        userId: "user-1",
        parentId: null,
        name: "New Root",
      });

      assert.equal(created.name, "New Root");
      assert.equal(created.position, 2); // Previous roots had 0 and 1
    });

    it("create defaults to 'Untitled collection' when name is omitted or undefined", async () => {
      const created1 = await service.create({
        projectId: "proj-2",
        userId: "user-1",
        parentId: null,
      });

      assert.equal(created1.name, "Untitled collection");

      const created2 = await service.create({
        projectId: "proj-2",
        userId: "user-1",
        parentId: null,
      });

      assert.equal(created2.name, "Untitled collection 2");
    });

    it("update renames folder successfully", async () => {
      const updated = await service.update({
        folderId: "f-root-2",
        userId: "user-1",
        patch: { name: "Music and Audio" },
      });

      assert.equal(updated.name, "Music and Audio");
    });

    it("remove succeeds when folder is empty", async () => {
      const res = await service.remove({ folderId: "f-root-2", userId: "user-1" });
      assert.equal(res, true);
      assert.equal(foldersInDb.some((f) => f.id === "f-root-2"), false);
    });

    it("assertFolderUsable returns null for null folderId", async () => {
      const result = await service.assertFolderUsable(null, "user-1", "proj-1");
      assert.equal(result, null);
    });

    it("assertFolderUsable returns folder when valid and owned", async () => {
      const result = await service.assertFolderUsable("f-root-1", "user-1", "proj-1");
      assert.equal(result.id, "f-root-1");
    });

    it("create supports optional color and description", async () => {
      const created = await service.create({
        projectId: "proj-1",
        userId: "user-1",
        name: "Cyberpunk Art",
        color: "#9C27B0",
        description: "Neon aesthetic collection for cyberpunk characters",
      });
      assert.equal(created.name, "Cyberpunk Art");
      assert.equal(created.color, "#9C27B0");
      assert.equal(created.description, "Neon aesthetic collection for cyberpunk characters");
    });

    it("unified edit: updates only color when only color is provided", async () => {
      const updated = await service.update({
        folderId: "f-root-1",
        userId: "user-1",
        patch: { color: "#FF5722" },
      });
      assert.equal(updated.id, "f-root-1");
      assert.equal(updated.name, "Scene 1"); // Unchanged
      assert.equal(updated.color, "#FF5722");
    });

    it("unified edit: updates only description when only description is provided", async () => {
      const updated = await service.update({
        folderId: "f-root-1",
        userId: "user-1",
        patch: { description: "Main assets for scene 1 storyboard" },
      });
      assert.equal(updated.id, "f-root-1");
      assert.equal(updated.name, "Scene 1"); // Unchanged
      assert.equal(updated.description, "Main assets for scene 1 storyboard");
    });

    it("unified edit: updates multiple parameters in a single API call", async () => {
      const updated = await service.update({
        folderId: "f-root-1",
        userId: "user-1",
        patch: {
          name: "Scene 1 Remastered",
          color: "#4CAF50",
          description: "High-resolution renders",
        },
      });
      assert.equal(updated.name, "Scene 1 Remastered");
      assert.equal(updated.color, "#4CAF50");
      assert.equal(updated.description, "High-resolution renders");
    });

    it("unified edit: clears color and description when explicitly set to null", async () => {
      // First set them
      await service.update({
        folderId: "f-root-1",
        userId: "user-1",
        patch: { color: "#123456", description: "Temporary description" },
      });
      // Then clear them
      const cleared = await service.update({
        folderId: "f-root-1",
        userId: "user-1",
        patch: { color: null, description: null },
      });
      assert.equal(cleared.color, null);
      assert.equal(cleared.description, null);
      assert.equal(cleared.name, "Scene 1"); // name remains untouched
    });

    it("validation: rejects invalid color type or overly long color", async () => {
      await assert.rejects(
        async () => {
          await service.update({
            folderId: "f-root-1",
            userId: "user-1",
            patch: { color: 12345 },
          });
        },
        (err) => {
          assert.equal(err.errorCode, "FOLDER_COLOR_INVALID");
          assert.equal(err.statusCode, 400);
          return true;
        }
      );

      await assert.rejects(
        async () => {
          await service.update({
            folderId: "f-root-1",
            userId: "user-1",
            patch: { color: "a".repeat(55) },
          });
        },
        (err) => {
          assert.equal(err.errorCode, "FOLDER_COLOR_INVALID");
          assert.equal(err.statusCode, 400);
          return true;
        }
      );
    });

    it("validation: rejects invalid description type or overly long description", async () => {
      await assert.rejects(
        async () => {
          await service.update({
            folderId: "f-root-1",
            userId: "user-1",
            patch: { description: ["invalid"] },
          });
        },
        (err) => {
          assert.equal(err.errorCode, "FOLDER_DESCRIPTION_INVALID");
          assert.equal(err.statusCode, 400);
          return true;
        }
      );

      await assert.rejects(
        async () => {
          await service.update({
            folderId: "f-root-1",
            userId: "user-1",
            patch: { description: "x".repeat(2001) },
          });
        },
        (err) => {
          assert.equal(err.errorCode, "FOLDER_DESCRIPTION_INVALID");
          assert.equal(err.statusCode, 400);
          return true;
        }
      );
    });

    it("assertFolderUsable throws NOT_FOUND when folder belongs to another user or project", async () => {
      await assert.rejects(
        async () => {
          await service.assertFolderUsable("f-root-1", "user-B", "proj-1");
        },
        (err) => {
          assert.equal(err.errorCode, "NOT_FOUND");
          assert.equal(err.statusCode, 404);
          return true;
        }
      );
    });
  });
});
}

// ─── Source: folderRepository.test.js ───
{
describe("FolderRepository Integration & Isolation (Task F-T3)", () => {
  let mockStorage = [];
  let workflowStorage = [];
  let repo;

  // Build a query chain mock simulating Supabase query builder
  function createMockClient() {
    return {
      from(tableName) {
        let filters = [];
        let orderSpecs = [];
        let isSingle = false;
        let isMaybeSingle = false;
        let isCountHead = false;
        let insertData = null;
        let updateData = null;
        let isDelete = false;

        const builder = {
          select(selectStr, options = {}) {
            if (options.head) isCountHead = true;
            return builder;
          },
          eq(col, val) {
            filters.push({ col, op: "eq", val });
            return builder;
          },
          in(col, vals) {
            filters.push({ col, op: "in", val: new Set(vals || []) });
            return builder;
          },
          not(col, op, val) {
            filters.push({ col, op: "not", val });
            return builder;
          },
          is(col, val) {
            filters.push({ col, op: "is", val });
            return builder;
          },
          order(col, { ascending } = { ascending: true }) {
            orderSpecs.push({ col, ascending });
            return builder;
          },
          insert(data) {
            insertData = data;
            return builder;
          },
          update(data) {
            updateData = data;
            return builder;
          },
          delete() {
            isDelete = true;
            return builder;
          },
          single() {
            isSingle = true;
            return builder.then();
          },
          maybeSingle() {
            isMaybeSingle = true;
            return builder.then();
          },
          async then(resolve, reject) {
            try {
              const targetStore =
                tableName === "folders"
                  ? mockStorage
                  : tableName === "trash"
                    ? []
                    : workflowStorage;

              if (insertData) {
                const inserted = {
                  id: insertData.id || `f-${Date.now()}-${Math.random()}`,
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                  ...insertData,
                };
                targetStore.push(inserted);
                const res = { data: inserted, error: null };
                return resolve ? resolve(res) : res;
              }

              if (isDelete) {
                const beforeLen = targetStore.length;
                const remaining = targetStore.filter((row) => {
                  return !filters.every((f) => {
                    if (f.op === "eq") return row[f.col] === f.val;
                    return true;
                  });
                });
                const deletedRows = targetStore.filter((row) => {
                  return filters.every((f) => {
                    if (f.op === "eq") return row[f.col] === f.val;
                    return true;
                  });
                });
                targetStore.length = 0;
                targetStore.push(...remaining);
                const res = { data: deletedRows, error: null };
                return resolve ? resolve(res) : res;
              }

              if (updateData) {
                let updatedRow = null;
                for (const row of targetStore) {
                  const match = filters.every((f) => {
                    if (f.op === "eq") return row[f.col] === f.val;
                    return true;
                  });
                  if (match) {
                    Object.assign(row, updateData);
                    updatedRow = row;
                  }
                }
                const res = { data: updatedRow, error: null };
                return resolve ? resolve(res) : res;
              }

              // Query / filter
              let filtered = targetStore.filter((row) => {
                return filters.every((f) => {
                  if (f.op === "eq") return row[f.col] === f.val;
                  if (f.op === "in") return f.val.has(row[f.col]);
                  if (f.op === "not") return row[f.col] !== f.val;
                  if (f.op === "is") return (row[f.col] ?? null) === f.val;
                  return true;
                });
              });

              if (isCountHead) {
                const res = { count: filtered.length, error: null };
                return resolve ? resolve(res) : res;
              }

              // Apply orders
              for (const { col, ascending } of orderSpecs) {
                filtered.sort((a, b) => {
                  const va = a[col] ?? "";
                  const vb = b[col] ?? "";
                  return ascending ? (va > vb ? 1 : -1) : (va < vb ? 1 : -1);
                });
              }

              let data = filtered;
              if (isSingle) data = filtered[0] || null;
              if (isMaybeSingle) data = filtered[0] || null;

              const res = { data, error: null };
              return resolve ? resolve(res) : res;
            } catch (err) {
              if (reject) return reject(err);
              throw err;
            }
          },
        };
        return builder;
      },
    };
  }

  beforeEach(() => {
    mockStorage = [
      {
        id: "folder-A1",
        project_id: "proj-A",
        user_id: "user-A",
        parent_id: null,
        name: "Folder A1",
        position: 0,
      },
      {
        id: "folder-A2",
        project_id: "proj-A",
        user_id: "user-A",
        parent_id: "folder-A1",
        name: "Folder A2 Child",
        position: 1,
      },
      {
        id: "folder-B1",
        project_id: "proj-B",
        user_id: "user-B",
        parent_id: null,
        name: "Folder B1",
        position: 0,
      },
    ];

    workflowStorage = [
      { id: "wf-1", project_id: "proj-A", folder_id: "folder-A1", user_id: "user-A" },
      { id: "wf-2", project_id: "proj-A", folder_id: "folder-A1", user_id: "user-A" },
      { id: "wf-3", project_id: "proj-A", folder_id: "folder-A2", user_id: "user-A" },
      { id: "wf-4", project_id: "proj-A", folder_id: null, user_id: "user-A" },
    ];

    repo = new FolderRepository(createMockClient());
  });

  describe("Multi-Tenant Isolation", () => {
    it("User B cannot find User A's folder via findOwned", async () => {
      const res = await repo.findOwned("folder-A1", "user-B");
      assert.equal(res, null);
    });

    it("User B cannot find User A's folder via findOwnedInProject", async () => {
      const res = await repo.findOwnedInProject("folder-A1", "proj-A", "user-B");
      assert.equal(res, null);
    });

    it("User B cannot update User A's folder via updateOwned", async () => {
      const res = await repo.updateOwned("folder-A1", "user-B", { name: "Hacked Folder" });
      assert.equal(res, null);
      // Verify storage was not mutated
      const target = mockStorage.find((f) => f.id === "folder-A1");
      assert.equal(target.name, "Folder A1");
    });

    it("User B cannot delete User A's folder via deleteOwned", async () => {
      const res = await repo.deleteOwned("folder-A1", "user-B");
      assert.equal(res, false);
      assert.equal(mockStorage.some((f) => f.id === "folder-A1"), true);
    });

    it("listByProject returns only folders for the specified project and user", async () => {
      const userAFolders = await repo.listByProject("proj-A", "user-A");
      assert.equal(userAFolders.length, 2);
      assert.deepEqual(userAFolders.map((f) => f.id), ["folder-A1", "folder-A2"]);

      const userBFolders = await repo.listByProject("proj-A", "user-B");
      assert.equal(userBFolders.length, 0);
    });
  });

  describe("Legitimate Owner Operations", () => {
    it("create adds a new folder with proper project and user scope", async () => {
      const created = await repo.create({
        projectId: "proj-A",
        userId: "user-A",
        parentId: null,
        name: "New Folder",
        position: 2,
      });

      assert.equal(created.project_id, "proj-A");
      assert.equal(created.user_id, "user-A");
      assert.equal(created.name, "New Folder");
      assert.equal(created.position, 2);
    });

    it("updateOwned successfully updates name and position for legitimate owner", async () => {
      const updated = await repo.updateOwned("folder-A1", "user-A", {
        name: "Renamed Folder",
        position: 10,
      });

      assert.equal(updated.name, "Renamed Folder");
      assert.equal(updated.position, 10);
      assert.equal(updated.project_id, "proj-A"); // Unchanged
    });

    it("updateOwned ignores attempts to modify projectId or userId", async () => {
      const updated = await repo.updateOwned("folder-A1", "user-A", {
        name: "Safe Name",
        projectId: "foreign-proj",
        userId: "foreign-user",
      });

      assert.equal(updated.name, "Safe Name");
      assert.equal(updated.project_id, "proj-A");
      assert.equal(updated.user_id, "user-A");
    });

    it("deleteOwned removes the folder for legitimate owner", async () => {
      const deleted = await repo.deleteOwned("folder-A2", "user-A");
      assert.equal(deleted, true);
      assert.equal(mockStorage.some((f) => f.id === "folder-A2"), false);
    });
  });

  describe("Absence and Blocking of Unscoped Methods", () => {
    it("unscoped findById throws an error preventing unscoped access", async () => {
      await assert.rejects(
        async () => {
          await repo.findById("folder-A1");
        },
        /unscoped repository access is forbidden/i
      );
    });

    it("unscoped deleteById throws an error preventing unscoped access", async () => {
      await assert.rejects(
        async () => {
          await repo.deleteById("folder-A1");
        },
        /unscoped repository access is forbidden/i
      );
    });

    it("unscoped delete throws an error preventing unscoped access", async () => {
      await assert.rejects(
        async () => {
          await repo.delete("folder-A1");
        },
        /unscoped repository access is forbidden/i
      );
    });
  });

  describe("Counting Helpers", () => {
    it("AssetRepository.countAssetsByFolder returns grouped folder counts for project assets (FolderRepository has zero assets queries)", async () => {
      assert.equal(repo.countAssetsByFolder, undefined);
      assert.equal(repo.countAssetsByFolderIds, undefined);
      assert.equal(repo.countAssetsIn, undefined);
      const assetRepo = new AssetRepository(createMockClient());
      const counts = await assetRepo.countAssetsByFolder("proj-A");
      assert.deepEqual(counts, {
        "folder-A1": 2,
        "folder-A2": 1,
      });
    });

    it("countChildren returns count of child folders", async () => {
      const count = await repo.countChildren("folder-A1", "user-A");
      assert.equal(count, 1);
    });

    it("AssetRepository.countAssetsIn returns count of assets directly in folder", async () => {
      const assetRepo = new AssetRepository(createMockClient());
      const count = await assetRepo.countAssetsIn("folder-A1", "user-A");
      assert.equal(count, 2);
    });

    it("countByProject returns total folder count in project", async () => {
      const count = await repo.countByProject("proj-A", "user-A");
      assert.equal(count, 2);
    });
  });
});
}

// ─── Source: folderRoutes.test.js ───
{
process.env.NODE_ENV = "test";

describe("Folder Routes HTTP Acceptance & Security (/v1/folders)", () => {
  let server;
  let baseUrl;
  let origGetUser;
  let origAssetService;
  let origSoftDeleteAssets;
  let origFindByUser;
  let origFindOwnedProject;
  let origEnsureDefaultProject;
  let origFindById;
  let origListByProject;
  let origListPaginated;
  let origFindOwned;
  let origFindOwnedInProject;
  let origCountByProject;
  let origCreate;
  let origUpdateOwned;
  let origDeleteOwned;
  let origCountAssetsByFolder;
  let origCountAssetsByFolderIds;
  let origCountChildren;
  let origCountAssetsIn;

  const PROJ_A = "00000000-0000-4000-8000-0000000000a1";
  const PROJ_B = "00000000-0000-4000-8000-0000000000b1";
  const PROJ_DEF = "00000000-0000-4000-8000-0000000000d1";
  const F_ROOT_A1 = "10000000-0000-4000-8000-0000000000a1";
  const F_SUB_A1 = "10000000-0000-4000-8000-0000000000a2";
  const F_LEAF_A1 = "10000000-0000-4000-8000-0000000000a3";
  const F_ROOT_B1 = "10000000-0000-4000-8000-0000000000b1";

  let projects = [];
  let folders = [];
  let workflows = [];
  let trashRows = [];
  let deletedFolderOrder = [];
  let nextUuidSeq = 1;
  const makeUuid = () => `20000000-0000-4000-8000-${String(nextUuidSeq++).padStart(12, "0")}`;

  before(async () => {
    origAssetService = folderService.assetService;
    origSoftDeleteAssets = db.assets.softDeleteAssets;
    origFindByUser = db.projects.findByUser;
    origFindOwnedProject = db.projects.findOwnedProject;
    origEnsureDefaultProject = db.projects.ensureDefaultProject;
    origFindById = db.projects.findById;
    origListByProject = db.folders.listByProject;
    origListPaginated = db.folders.listPaginated;
    origFindOwned = db.folders.findOwned;
    origFindOwnedInProject = db.folders.findOwnedInProject;
    origCountByProject = db.folders.countByProject;
    origCreate = db.folders.create;
    origUpdateOwned = db.folders.updateOwned;
    origDeleteOwned = db.folders.deleteOwned;
    origCountAssetsByFolder = db.assets.countAssetsByFolder;
    origCountAssetsByFolderIds = db.assets.countAssetsByFolderIds;
    origCountChildren = db.folders.countChildren;
    origCountAssetsIn = db.assets.countAssetsIn;

    origGetUser = supabase.auth.getUser;
    supabase.auth.getUser = async (token) => {
      if (token === "token-user-A") return { data: { user: { id: "user-A" } }, error: null };
      if (token === "token-user-B") return { data: { user: { id: "user-B" } }, error: null };
      return { data: { user: null }, error: new Error("Invalid token") };
    };

    const app = express();
    app.use(express.json());
    app.use("/v1/projects", projectsRouter);
    app.use("/v1/folders", foldersRouter);
    app.use(v1NotFoundHandler);
    app.use(v1ErrorHandler);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    folderService.assetService = origAssetService;
    db.assets.softDeleteAssets = origSoftDeleteAssets;
    db.projects.findByUser = origFindByUser;
    db.projects.findOwnedProject = origFindOwnedProject;
    db.projects.ensureDefaultProject = origEnsureDefaultProject;
    db.projects.findById = origFindById;
    db.folders.listByProject = origListByProject;
    db.folders.listPaginated = origListPaginated;
    db.folders.findOwned = origFindOwned;
    db.folders.findOwnedInProject = origFindOwnedInProject;
    db.folders.countByProject = origCountByProject;
    db.folders.create = origCreate;
    db.folders.updateOwned = origUpdateOwned;
    db.folders.deleteOwned = origDeleteOwned;
    db.assets.countAssetsByFolder = origCountAssetsByFolder;
    db.assets.countAssetsByFolderIds = origCountAssetsByFolderIds;
    db.folders.countChildren = origCountChildren;
    db.assets.countAssetsIn = origCountAssetsIn;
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

  beforeEach(() => {
    projects = [
      { id: PROJ_A, user_id: "user-A", project_name: "User A Project", is_default: false },
      { id: PROJ_B, user_id: "user-B", project_name: "User B Project", is_default: false },
      { id: PROJ_DEF, user_id: "user-A", project_name: "Default", is_default: true },
    ];

    folders = [
      {
        id: F_ROOT_A1,
        project_id: PROJ_A,
        user_id: "user-A",
        parent_id: null,
        name: "Scene 1",
        position: 0,
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
      },
      {
        id: F_SUB_A1,
        project_id: PROJ_A,
        user_id: "user-A",
        parent_id: F_ROOT_A1,
        name: "Shots",
        position: 0,
        created_at: "2026-12-01T01:00:00.000Z",
        updated_at: "2026-12-01T01:00:00.000Z",
      },
      {
        id: F_ROOT_B1,
        project_id: PROJ_B,
        user_id: "user-B",
        parent_id: null,
        name: "Scene 1",
        position: 0,
        created_at: "2026-12-01T02:00:00.000Z",
        updated_at: "2026-12-01T02:00:00.000Z",
      },
    ];

    workflows = [
      { id: "wf-1", project_id: PROJ_A, folder_id: F_ROOT_A1, user_id: "user-A" },
    ];
    trashRows = [];
    deletedFolderOrder = [];

    db.projects.findByUser = async (userId, projectId) => {
      const p = projects.find((proj) => proj.id === projectId && proj.user_id === userId);
      return p ? [p] : [];
    };
    db.projects.findOwnedProject = async (projectId, userId) =>
      projects.find((proj) => proj.id === projectId && proj.user_id === userId) || null;
    db.projects.ensureDefaultProject = async (userId) =>
      projects.find((proj) => proj.user_id === userId && proj.is_default === true) || null;
    db.projects.findById = async (projectId) =>
      projects.find((proj) => proj.id === projectId) || null;

    db.folders.listByProject = async (projectId, userId) =>
      folders
        .filter((f) => f.project_id === projectId && f.user_id === userId)
        .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

    db.folders.listPaginated = async ({ userId, projectId = null, parentId = undefined, limit = 50, decodedCursor = null }) => {
      let rows = folders.filter((f) => f.user_id === userId);
      if (projectId) rows = rows.filter((f) => f.project_id === projectId);
      if (parentId === "root" || parentId === null) {
        rows = rows.filter((f) => (f.parent_id ?? null) === null);
      } else if (typeof parentId === "string" && parentId) {
        rows = rows.filter((f) => f.parent_id === parentId);
      }
      rows.sort((a, b) => a.position - b.position || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id.localeCompare(b.id)));
      if (decodedCursor) {
        rows = rows.filter((f) => {
          if (f.position !== decodedCursor.p) return f.position > decodedCursor.p;
          if (f.name !== decodedCursor.n) return f.name > decodedCursor.n;
          return f.id > decodedCursor.id;
        });
      }
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const last = hasMore ? items[items.length - 1] : null;
      return {
        items,
        hasMore,
        nextCursor: last ? encodeCursor({ v: 1, p: last.position, n: last.name, id: last.id }) : null,
      };
    };

    db.folders.findOwned = async (folderId, userId) =>
      folders.find((f) => f.id === folderId && f.user_id === userId) || null;
    db.folders.findOwnedInProject = async (folderId, projectId, userId) =>
      folders.find((f) => f.id === folderId && f.project_id === projectId && f.user_id === userId) || null;
    db.folders.countByProject = async (projectId, userId) =>
      folders.filter((f) => f.project_id === projectId && f.user_id === userId).length;
    db.folders.create = async ({ projectId, userId, parentId, name, color, description, position }) => {
      const newFolder = {
        id: makeUuid(),
        project_id: projectId,
        user_id: userId,
        parent_id: parentId || null,
        name,
        color: color || null,
        description: description || null,
        position,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      folders.push(newFolder);
      return newFolder;
    };
    db.folders.updateOwned = async (folderId, userId, patch) => {
      const f = folders.find((fol) => fol.id === folderId && fol.user_id === userId);
      if (!f) return null;
      if (patch.name !== undefined) f.name = patch.name;
      if (patch.color !== undefined) f.color = patch.color;
      if (patch.description !== undefined) f.description = patch.description;
      if (patch.parentId !== undefined) f.parent_id = patch.parentId;
      if (patch.position !== undefined) f.position = patch.position;
      f.updated_at = new Date().toISOString();
      return f;
    };
    db.folders.deleteOwned = async (folderId, userId) => {
      const idx = folders.findIndex((fol) => fol.id === folderId && fol.user_id === userId);
      if (idx === -1) return false;
      deletedFolderOrder.push(folderId);
      folders.splice(idx, 1);
      return true;
    };
    db.assets.softDeleteAssets = async ({ assetIds = [], workflowIds = [], userId } = {}) => {
      const targetIds = assetIds.length ? assetIds : workflowIds;
      const inserted = [];
      for (const workflowId of targetIds) {
        if (!trashRows.some((t) => t.workflow_id === workflowId)) {
          const row = {
            id: workflowId,
            asset_id: workflowId,
            workflow_id: workflowId,
            user_id: userId,
            deleted_at: "2026-11-21T00:00:00.000Z",
          };
          trashRows.push(row);
          inserted.push(row);
        }
      }
      return inserted;
    };
    db.assets.countAssetsByFolder = async (projectId) => {
      const map = {};
      for (const wf of workflows) {
        if (wf.project_id === projectId && wf.folder_id) {
          map[wf.folder_id] = (map[wf.folder_id] || 0) + 1;
        }
      }
      return map;
    };
    db.assets.countAssetsByFolderIds = async (folderIds, userId) => {
      const map = {};
      for (const wf of workflows) {
        if (wf.folder_id && folderIds.includes(wf.folder_id) && (!userId || wf.user_id === userId)) {
          map[wf.folder_id] = (map[wf.folder_id] || 0) + 1;
        }
      }
      return map;
    };
    db.folders.countChildren = async (folderId, userId) =>
      folders.filter((f) => f.parent_id === folderId && f.user_id === userId).length;
    db.assets.countAssetsIn = async (folderId) =>
      workflows.filter((wf) => wf.folder_id === folderId).length;

    folderService.assetService = {
      listOwnedAssetIdsInFolders: async ({ folderIds, projectId }) =>
        workflows.filter((wf) => wf.project_id === projectId && folderIds.includes(wf.folder_id)).map((wf) => wf.id),
      unlinkAssetsFromFolders: async ({ assetIds, folderIds, projectId }) => {
        const unlinked = [];
        for (const wf of workflows) {
          if (wf.project_id === projectId && assetIds.includes(wf.id) && folderIds.includes(wf.folder_id)) {
            wf.folder_id = null;
            unlinked.push(wf.id);
          }
        }
        return { asset_ids: unlinked, workflow_ids: unlinked, count: unlinked.length };
      },
    };
  });

  describe("Authentication & Boundary Hardening", () => {
    it("returns 401 when request is unauthenticated (no token)", async () => {
      const res = await fetch(`${baseUrl}/v1/folders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Unauth Folder", project_id: PROJ_A }),
      });
      assert.equal(res.status, 401);
    });

    it("ignores internal secret and returns 401 for folder routes even if INTERNAL_AUTH_ENABLED=true", async () => {
      const origEnabled = process.env.INTERNAL_AUTH_ENABLED;
      process.env.INTERNAL_AUTH_ENABLED = "true";
      try {
        const res = await fetch(`${baseUrl}/v1/folders`, {
          method: "POST",
          headers: {
            "x-internal-secret": process.env.INTERNAL_SECRET,
            "x-user-id": "user-A",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "Secret Folder", project_id: PROJ_A }),
        });
        assert.equal(res.status, 401);
      } finally {
        process.env.INTERNAL_AUTH_ENABLED = origEnabled;
      }
    });

    it("returns 404 when User B tries to create, get, list, update, or delete User A's folder/project", async () => {
      const c = await fetch(`${baseUrl}/v1/folders`, {
        method: "POST",
        headers: { Authorization: "Bearer token-user-B", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Cross Folder", project_id: PROJ_A }),
      });
      assert.equal(c.status, 404);

      const l = await fetch(`${baseUrl}/v1/folders?project_id=${PROJ_A}`, {
        headers: { Authorization: "Bearer token-user-B" },
      });
      assert.equal(l.status, 404);

      const g = await fetch(`${baseUrl}/v1/folders/${F_ROOT_A1}`, {
        headers: { Authorization: "Bearer token-user-B" },
      });
      assert.equal(g.status, 404);

      const p = await fetch(`${baseUrl}/v1/folders/${F_ROOT_A1}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer token-user-B", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Attacker Rename" }),
      });
      assert.equal(p.status, 404);

      const d = await fetch(`${baseUrl}/v1/folders/${F_ROOT_A1}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer token-user-B" },
      });
      assert.equal(d.status, 404);
      assert.equal(folders.some((f) => f.id === F_ROOT_A1), true);
      assert.equal(workflows.find((w) => w.id === "wf-1").folder_id, F_ROOT_A1);
      assert.equal(trashRows.length, 0);
    });
  });

  describe("/v1/folders CRUD, pagination, default project & parent inference", () => {
    it("GET /v1/folders supports user-wide list, project_id (UUID & default), parent_id (root & UUID), and folder-mode cursor pagination", async () => {
      folders.push({
        id: "10000000-0000-4000-8000-0000000000d9",
        project_id: PROJ_DEF,
        user_id: "user-A",
        parent_id: null,
        name: "Default Root",
        position: 0,
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
      });

      // Page 1 (user-wide, limit=2)
      const r1 = await fetch(`${baseUrl}/v1/folders?limit=2`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(r1.status, 200);
      const b1 = await r1.json();
      assert.equal(b1.data.length, 2);
      assert.deepEqual(Object.keys(b1.data[0]).sort(), [
        "asset_count",
        "color",
        "created_at",
        "description",
        "id",
        "name",
        "parent_id",
        "position",
        "project_id",
        "updated_at",
      ]);
      assert.equal(b1.meta.limit, 2);
      assert.equal(b1.meta.has_more, true);
      assert.ok(b1.meta.next_cursor);

      // Page 2
      const r2 = await fetch(`${baseUrl}/v1/folders?limit=2&cursor=${encodeURIComponent(b1.meta.next_cursor)}`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(r2.status, 200);
      const b2 = await r2.json();
      assert.equal(b2.data.length, 1);
      assert.equal(b2.meta.has_more, false);
      assert.equal(b2.meta.next_cursor, null);

      // project_id=default
      const rDef = await fetch(`${baseUrl}/v1/folders?project_id=default`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      const bDef = await rDef.json();
      assert.deepEqual(bDef.data.map((f) => f.project_id), [PROJ_DEF]);

      // parent_id=root scoped to PROJ_A
      const rRoot = await fetch(`${baseUrl}/v1/folders?project_id=${PROJ_A}&parent_id=root`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      const bRoot = await rRoot.json();
      assert.deepEqual(bRoot.data.map((f) => f.id), [F_ROOT_A1]);
      assert.equal(bRoot.data[0].asset_count, 1);

      // parent_id=UUID
      const rChild = await fetch(`${baseUrl}/v1/folders?parent_id=${F_ROOT_A1}`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      const bChild = await rChild.json();
      assert.deepEqual(bChild.data.map((f) => f.id), [F_SUB_A1]);

      // Tampered cursor -> 400 invalid_cursor
      const rBad = await fetch(`${baseUrl}/v1/folders?cursor=bad`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(rBad.status, 400);
      assert.equal((await rBad.json()).error.code, "invalid_cursor");
    });

    it("GET /v1/folders/:id returns owned Folder DTO with asset_count", async () => {
      const res = await fetch(`${baseUrl}/v1/folders/${F_ROOT_A1}`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data.id, F_ROOT_A1);
      assert.equal(body.data.asset_count, 1);
    });

    it("POST /v1/folders defaults omitted project_id to default project and infers from parent_id when supplied", async () => {
      // Omitted project_id, no parent_id -> default project
      const rDef = await fetch(`${baseUrl}/v1/folders`, {
        method: "POST",
        headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Inbox Folder" }),
      });
      assert.equal(rDef.status, 201);
      const bDef = await rDef.json();
      assert.equal(bDef.data.project_id, PROJ_DEF);
      assert.equal(bDef.data.parent_id, null);

      // Omitted project_id, parent_id supplied -> inferred from parent's project (PROJ_A)
      const rInfer = await fetch(`${baseUrl}/v1/folders`, {
        method: "POST",
        headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Angles", parent_id: F_ROOT_A1, color: "#E91E63", description: "Camera angles" }),
      });
      assert.equal(rInfer.status, 201);
      const bInfer = await rInfer.json();
      assert.equal(bInfer.data.project_id, PROJ_A);
      assert.equal(bInfer.data.parent_id, F_ROOT_A1);
      assert.equal(bInfer.data.color, "#E91E63");
      assert.equal(bInfer.data.description, "Camera angles");

      // Legacy nested POST /v1/projects/:id/folders -> 404
      const rLegacy = await fetch(`${baseUrl}/v1/projects/${PROJ_A}/folders`, {
        method: "POST",
        headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Legacy" }),
      });
      assert.equal(rLegacy.status, 404);
    });

    it("PATCH /v1/folders/:id updates partial fields and rejects invalid name/cycle", async () => {
      const r1 = await fetch(`${baseUrl}/v1/folders/${F_ROOT_A1}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
        body: JSON.stringify({ color: "#2196F3", description: "Updated desc" }),
      });
      assert.equal(r1.status, 200);
      const b1 = await r1.json();
      assert.equal(b1.data.name, "Scene 1");
      assert.equal(b1.data.color, "#2196F3");
      assert.equal(b1.data.description, "Updated desc");

      const rMove = await fetch(`${baseUrl}/v1/folders/${F_SUB_A1}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
        body: JSON.stringify({ parent_id: null }),
      });
      assert.equal(rMove.status, 200);
      assert.equal((await rMove.json()).data.parent_id, null);

      const rCycle = await fetch(`${baseUrl}/v1/folders/${F_ROOT_A1}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
        body: JSON.stringify({ parent_id: F_ROOT_A1 }),
      });
      assert.equal(rCycle.status, 400);
      assert.equal((await rCycle.json()).error.code, "folder_cycle");

      const rBadName = await fetch(`${baseUrl}/v1/folders`, {
        method: "POST",
        headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "   ", project_id: PROJ_A }),
      });
      assert.equal(rBadName.status, 400);
      assert.equal((await rBadName.json()).error.code, "folder_name_invalid");
    });

    it("DELETE /v1/folders/:id deletes subtree deepest-first, trashes contained assets, and returns 200 receipt", async () => {
      folders.push({
        id: F_LEAF_A1,
        project_id: PROJ_A,
        user_id: "user-A",
        parent_id: F_SUB_A1,
        name: "Takes",
        position: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      workflows.push(
        { id: "wf-sub", project_id: PROJ_A, folder_id: F_SUB_A1, user_id: "user-A" },
        { id: "wf-leaf", project_id: PROJ_A, folder_id: F_LEAF_A1, user_id: "user-A" }
      );

      const res = await fetch(`${baseUrl}/v1/folders/${F_ROOT_A1}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer token-user-A" },
      });

      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data.id, F_ROOT_A1);
      assert.equal(body.data.deleted, true);
      assert.equal(body.data.deleted_folder_count, 3);
      assert.equal(body.data.trashed_asset_count, 3);
      assert.deepEqual(deletedFolderOrder, [F_LEAF_A1, F_SUB_A1, F_ROOT_A1]);
      assert.equal(workflows.every((wf) => wf.folder_id === null), true);
      assert.deepEqual(trashRows.map((t) => t.workflow_id).sort(), ["wf-1", "wf-leaf", "wf-sub"]);
    });

    it("DELETE /v1/folders/:id preserves already-trashed assets, returns 409 media_processing on in-flight, and enforces rate limit 429", async () => {
      const origFindStatuses = db.assetMedia.findMediaStatusesByAssetIds;
      db.assetMedia.findMediaStatusesByAssetIds = async () =>
        new Map([["wf-1", [{ id: "m-proc", status: "processing", url: null }]]]);

      try {
        const res = await fetch(`${baseUrl}/v1/folders/${F_ROOT_A1}`, {
          method: "DELETE",
          headers: { Authorization: "Bearer token-user-A" },
        });
        assert.equal(res.status, 409);
        assert.equal((await res.json()).error.code, "media_processing");
        assert.equal(folders.some((f) => f.id === F_ROOT_A1), true);
      } finally {
        db.assetMedia.findMediaStatusesByAssetIds = origFindStatuses;
      }

      setLimiterForTest("folderWrite", {
        consume: async () => {
          const err = new Error("Rate limit exceeded");
          err.msBeforeNext = 15000;
          throw err;
        },
      });
      try {
        const rl = await fetch(`${baseUrl}/v1/folders`, {
          method: "POST",
          headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Spam", project_id: PROJ_A }),
        });
        assert.equal(rl.status, 429);
      } finally {
        resetLimitersForTest();
      }
    });
  });

  describe("FolderRepository.listPaginated (mode: folder cursor)", () => {
    it("applies position/name/id ASC ordering, parent_id=root IS NULL, and safe quoted PostgREST cursor filter", async () => {
      const repo = new FolderRepository();
      const calls = { eq: [], is: [], or: [], order: [], limit: [] };
      const F1 = "10000000-0000-4000-8000-000000000001";
      const F2 = "10000000-0000-4000-8000-000000000002";
      const b = {
        select: () => b,
        eq: (c, v) => { calls.eq.push([c, v]); return b; },
        is: (c, v) => { calls.is.push([c, v]); return b; },
        or: (expr) => { calls.or.push(expr); return b; },
        order: (c, opts) => { calls.order.push([c, opts]); return b; },
        limit: (n) => { calls.limit.push(n); return b; },
        then: (resolve) => resolve({
          data: [
            { id: F1, position: 0, name: "Alpha, 1" },
            { id: F2, position: 1, name: "Beta" },
          ],
          error: null,
        }),
      };
      repo.client = () => ({ from: () => b });

      const res = await repo.listPaginated({
        userId: "user-A",
        parentId: "root",
        limit: 1,
        decodedCursor: { v: 1, p: 0, n: 'A, "quoted"', id: F1 },
      });

      assert.deepEqual(calls.is, [["parent_id", null]]);
      assert.deepEqual(calls.limit, [2]);
      assert.deepEqual(calls.order, [
        ["position", { ascending: true }],
        ["name", { ascending: true }],
        ["id", { ascending: true }],
      ]);
      assert.equal(
        calls.or[0],
        `position.gt.0,and(position.eq.0,name.gt."A, \\"quoted\\""),and(position.eq.0,name.eq."A, \\"quoted\\"",id.gt.${F1})`
      );
      assert.equal(res.items.length, 1);
      assert.equal(res.hasMore, true);
      assert.ok(res.nextCursor);
    });
  });
});
}

// ─── Source: assetFolderMove.test.js ───
{
process.env.NODE_ENV = "test";

describe("Asset Folder Move Route & Mass-Assignment Defense (Task F-T6)", () => {
  let server;
  let baseUrl;
  let origGetUser;

  let origProjectsFindByUser;
  let origProjectsFindById;
  let origFoldersFindOwned;
  let origFoldersFindOwnedInProject;
  let origAssetsFindById;
  let origAssetsFindOwnershipById;
  let origAssetsFindOwnershipByIds;
  let origAssetsUpdateFolderId;
  let origAssetsUpdateFields;
  let origAssetMediaFindByAssetIds;

  // In-memory mock store
  let projects = [];
  let folders = [];
  let workflows = [];

  before(async () => {
    origProjectsFindByUser = db.projects.findByUser;
    origProjectsFindById = db.projects.findById;
    origFoldersFindOwned = db.folders.findOwned;
    origFoldersFindOwnedInProject = db.folders.findOwnedInProject;
    origAssetsFindById = db.assets.findById;
    origAssetsFindOwnershipById = db.assets.findOwnershipById;
    origAssetsFindOwnershipByIds = db.assets.findOwnershipByIds;
    origAssetsUpdateFolderId = db.assets.updateFolderId;
    origAssetsUpdateFields = db.assets.updateFields;
    origAssetMediaFindByAssetIds = db.assetMedia.findByAssetIds;

    origGetUser = supabase.auth.getUser;
    supabase.auth.getUser = async (token) => {
      if (token === "token-user-A") {
        return { data: { user: { id: "user-A" } }, error: null };
      }
      if (token === "token-user-B") {
        return { data: { user: { id: "user-B" } }, error: null };
      }
      return { data: { user: null }, error: new Error("Invalid token") };
    };

    const app = express();
    app.use(express.json());
    app.use("/v1/assets", assetsRouter);
    app.use(v1NotFoundHandler);
    app.use(v1ErrorHandler);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    db.projects.findByUser = origProjectsFindByUser;
    db.projects.findById = origProjectsFindById;
    db.folders.findOwned = origFoldersFindOwned;
    db.folders.findOwnedInProject = origFoldersFindOwnedInProject;
    db.assets.findById = origAssetsFindById;
    db.assets.findOwnershipById = origAssetsFindOwnershipById;
    db.assets.findOwnershipByIds = origAssetsFindOwnershipByIds;
    db.assets.updateFolderId = origAssetsUpdateFolderId;
    db.assets.updateFields = origAssetsUpdateFields;
    db.assetMedia.findByAssetIds = origAssetMediaFindByAssetIds;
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

  beforeEach(() => {
    projects = [
      { id: "proj-A1", user_id: "user-A", name: "User A Project 1" },
      { id: "proj-A2", user_id: "user-A", name: "User A Project 2" },
      { id: "proj-B1", user_id: "user-B", name: "User B Project 1" },
    ];

    folders = [
      {
        id: "00000000-0000-4000-8000-0000000000a1",
        project_id: "proj-A1",
        user_id: "user-A",
        parent_id: null,
        name: "Scene 1",
        position: 0,
      },
      {
        id: "00000000-0000-4000-8000-0000000000a2",
        project_id: "proj-A1",
        user_id: "user-A",
        parent_id: null,
        name: "Scene 2",
        position: 1,
      },
      {
        id: "00000000-0000-4000-8000-0000000000a3",
        project_id: "proj-A2",
        user_id: "user-A",
        parent_id: null,
        name: "Project 2 Folder",
        position: 0,
      },
      {
        id: "00000000-0000-4000-8000-0000000000b1",
        project_id: "proj-B1",
        user_id: "user-B",
        parent_id: null,
        name: "Bob Folder",
        position: 0,
      },
    ];

    workflows = [
      {
        id: "wf-A-1",
        project_id: "proj-A1",
        user_id: "user-A",
        folder_id: "00000000-0000-4000-8000-0000000000a1",
        display_name: "Workflow A1",
        create_time: new Date().toISOString(),
      },
      {
        id: "wf-B-1",
        project_id: "proj-B1",
        user_id: "user-B",
        folder_id: "00000000-0000-4000-8000-0000000000b1",
        display_name: "Workflow B1",
        create_time: new Date().toISOString(),
      },
    ];

    // Mock db.projects
    db.projects.findByUser = async (userId, projectId) => {
      const p = projects.find((proj) => proj.id === projectId && proj.user_id === userId);
      return p ? [p] : [];
    };
    db.projects.findById = async (projectId) => {
      return projects.find((proj) => proj.id === projectId) || null;
    };

    // Mock db.folders
    db.folders.findOwned = async (folderId, userId) => {
      return folders.find((f) => f.id === folderId && f.user_id === userId) || null;
    };
    db.folders.findOwnedInProject = async (folderId, projectId, userId) => {
      return (
        folders.find(
          (f) => f.id === folderId && f.project_id === projectId && f.user_id === userId
        ) || null
      );
    };

    // Mock db.assets
    db.assets.findById = async (id) => {
      return workflows.find((w) => w.id === id) || null;
    };
    db.assets.findOwnershipById = async (id) => {
      const wf = workflows.find((w) => w.id === id);
      if (!wf) return null;
      const proj = projects.find((p) => p.id === wf.project_id);
      return { id: wf.id, project: proj ? { user_id: proj.user_id } : null };
    };
    db.assets.findOwnershipByIds = async (ids) => {
      return (ids || [])
        .map((id) => {
          const wf = workflows.find((w) => w.id === id);
          if (!wf) return null;
          const proj = projects.find((p) => p.id === wf.project_id);
          return { id: wf.id, project: proj ? { user_id: proj.user_id } : null };
        })
        .filter(Boolean);
    };
    db.assets.updateFolderId = async (workflowId, folderId, userId, projectId) => {
      const wf = workflows.find(
        (w) =>
          w.id === workflowId &&
          (!userId || w.user_id === userId) &&
          (!projectId || w.project_id === projectId)
      );
      if (!wf) return null;
      wf.folder_id = folderId;
      return wf;
    };
    db.assets.updateFields = async (workflowId, fields) => {
      const wf = workflows.find((w) => w.id === workflowId);
      if (!wf) return null;
      Object.assign(wf, fields);
      return wf;
    };
    db.assetMedia.findByAssetIds = async () => [];
  });

  describe("PATCH /v1/assets/:id - Consolidated Asset Folder Move Route", () => {
    it("Scenario 8: moves asset from folder A to folder B in same project", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ folder_id: "00000000-0000-4000-8000-0000000000a2" }),
      });

      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data?.folder_id, "00000000-0000-4000-8000-0000000000a2");
      assert.equal(workflows.find((w) => w.id === "wf-A-1").folder_id, "00000000-0000-4000-8000-0000000000a2");
    });

    it("Scenario 8: moves asset to null (returns to project root)", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ folder_id: null }),
      });

      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data?.folder_id, null);
      assert.equal(workflows.find((w) => w.id === "wf-A-1").folder_id, null);
    });

    it("Scenario 8: moves asset with folder_id='none' (returns to project root)", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ folder_id: "none" }),
      });

      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data?.folder_id, null);
    });

    it("refuses moving asset to a foreign folder (User B's folder) -> 404", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ folder_id: "00000000-0000-4000-8000-0000000000b1" }),
      });

      assert.equal(res.status, 404);
      const body = await res.json();
      assert.equal(body.error?.type, "not_found_error");
      // Asset folder must NOT change
      assert.equal(workflows.find((w) => w.id === "wf-A-1").folder_id, "00000000-0000-4000-8000-0000000000a1");
    });

    it("refuses moving asset to a folder of another project of the same user -> 404", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ folder_id: "00000000-0000-4000-8000-0000000000a3" }),
      });

      assert.equal(res.status, 404);
      const body = await res.json();
      assert.equal(body.error?.type, "not_found_error");
      assert.equal(workflows.find((w) => w.id === "wf-A-1").folder_id, "00000000-0000-4000-8000-0000000000a1");
    });

    it("refuses moving another user's asset to root (cross-tenant) -> 404", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-B",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ folder_id: null }),
      });

      assert.equal(res.status, 404);
      const body = await res.json();
      assert.equal(body.error?.type, "not_found_error");
    });

    it("refuses moving another user's asset into own folder (cross-tenant theft) -> 404", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-B",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ folder_id: "00000000-0000-4000-8000-0000000000b1" }),
      });

      assert.equal(res.status, 404);
      const body = await res.json();
      assert.equal(body.error?.type, "not_found_error");
    });

    it("returns 401 when unauthenticated", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder_id: null }),
      });

      assert.equal(res.status, 401);
    });

    it("ignores internal secret and returns 401 even if INTERNAL_AUTH_ENABLED=true", async () => {
      const origEnabled = process.env.INTERNAL_AUTH_ENABLED;
      process.env.INTERNAL_AUTH_ENABLED = "true";
      try {
        const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
          method: "PATCH",
          headers: {
            "x-internal-secret": process.env.INTERNAL_SECRET,
            "x-user-id": "user-A",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ folder_id: null }),
        });

        assert.equal(res.status, 401);
      } finally {
        process.env.INTERNAL_AUTH_ENABLED = origEnabled;
      }
    });

    it("returns 404 if folder is deleted concurrently (FK violation 23503 race in AssetService.moveToFolder)", async () => {
      const origUpdate = db.assets.updateFolderId;
      db.assets.updateFolderId = async () => {
        const err = new Error("insert or update on table 'assets' violates foreign key constraint");
        err.code = "23503";
        throw err;
      };

      try {
        await assert.rejects(
          () =>
            assetService.moveToFolder({
              assetId: "wf-A-1",
              folderId: "00000000-0000-4000-8000-0000000000a2",
              userId: "user-A",
            }),
          (err) => err.statusCode === 404 && err.errorCode === "NOT_FOUND"
        );
      } finally {
        db.assets.updateFolderId = origUpdate;
      }
    });
  });

  describe("Mass-Assignment Defense on Strict /v1/assets/:id PATCH Schema", () => {
    it("PATCH /v1/assets/:id rejects camelCase folderId with 400 even if name is present", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Valid Rename", folderId: "00000000-0000-4000-8000-0000000000a2" }),
      });

      assert.equal(res.status, 400);
      const data = await res.json();
      assert.equal(data.error?.type, "validation_error");
    });

    it("PATCH /v1/assets/:id rejects project_id with 400 even if name is present", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Valid Rename", project_id: "proj-A2" }),
      });

      assert.equal(res.status, 400);
      const data = await res.json();
      assert.equal(data.error?.type, "validation_error");
    });

    it("PATCH /v1/assets/:id rejects projectId with 400 even if name is present", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Valid Rename", projectId: "proj-A2" }),
      });

      assert.equal(res.status, 400);
      const data = await res.json();
      assert.equal(data.error?.type, "validation_error");
    });

    it("PATCH /v1/assets/:id rejects user_id and userId with 400 even if name is present", async () => {
      const resSnake = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Valid Rename", user_id: "user-B" }),
      });
      assert.equal(resSnake.status, 400);

      const resCamel = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Valid Rename", userId: "user-B" }),
      });
      assert.equal(resCamel.status, 400);
    });

    it("PATCH /v1/assets/:id rejects deleted_at with 400 even if name is present", async () => {
      const res = await fetch(`${baseUrl}/v1/assets/wf-A-1`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer token-user-A",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Valid Rename", deleted_at: null }),
      });

      assert.equal(res.status, 400);
      const data = await res.json();
      assert.equal(data.error?.type, "validation_error");
    });
  });

  describe("Wave 1A: FolderService failed-only asset deletion via #workspace/tools deleteAsset", () => {
    it("delegates failed-only asset cleanup through #workspace/tools deleteAsset and supports legacy deleteWorkflow mock fallback", async () => {
      const folderRow = { id: "f-wave1a", project_id: "proj-1", user_id: "user-1", parent_id: null, name: "Cleanup" };
      const deleteAssetCalls = [];

      const service = new FolderService({
        folderRepo: {
          findOwned: async () => folderRow,
          listByProject: async () => [folderRow],
          deleteOwned: async () => true,
        },
        assetMediaRepo: {
          findMediaStatusesByAssetIds: async () =>
            new Map([["asset-failed-1", [{ id: "m-fail", status: "failed", url: null }]]]),
        },
        assetService: {
          listOwnedAssetIdsInFolders: async () => ["asset-failed-1"],
          deleteAsset: async (args) => {
            deleteAssetCalls.push(args);
            return { assetId: args.assetId, deletedMediaCount: 1 };
          },
        },
      });

      const ok = await service.remove({ folderId: "f-wave1a", userId: "user-1" });
      assert.equal(ok, true);
      assert.deepEqual(deleteAssetCalls, [{ assetId: "asset-failed-1", userId: "user-1" }]);

      // Legacy mock fallback when assetService only exposes deleteWorkflow
      const legacyDeleteCalls = [];
      const legacyService = new FolderService({
        folderRepo: {
          findOwned: async () => folderRow,
          listByProject: async () => [folderRow],
          deleteOwned: async () => true,
        },
        assetMediaRepo: {
          findMediaStatusesByAssetIds: async () =>
            new Map([["asset-failed-legacy", [{ id: "m-fail-2", status: "failed", url: null }]]]),
        },
        assetService: {
          listOwnedWorkflowIdsInFolders: async () => ["asset-failed-legacy"],
          deleteWorkflow: async (args) => {
            legacyDeleteCalls.push(args);
            return { workflowId: args.workflowId, deletedMediaCount: 1 };
          },
        },
      });

      const legacyOk = await legacyService.remove({ folderId: "f-wave1a", userId: "user-1" });
      assert.equal(legacyOk, true);
      assert.equal(legacyDeleteCalls.length, 1);
      assert.equal(legacyDeleteCalls[0].assetId, "asset-failed-legacy");
      assert.equal(legacyDeleteCalls[0].workflowId, "asset-failed-legacy");
      assert.equal(legacyDeleteCalls[0].userId, "user-1");
    });
  });
});
}
