/**
 * Lightweight read-only folder query & tree validation port.
 *
 * Separating folder read/validation (`findOwned`, `assertFolderUsable`,
 * `validateAndAssertUsable`, `getSubtreeFolderIds`) from folder cascade deletion
 * (`FolderService.deleteFolder`) eliminates the circular initialization dependency
 * between `FolderService` and `AssetService`.
 */

import { FolderError } from "../../errors.js";
import { indexChildren, collectDescendantIds } from "./folderTree.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createFolderQueryPort({ folderRepo } = {}) {
  async function findOwned(folderId, userId) {
    if (!folderRepo || typeof folderRepo.findOwned !== "function") return null;
    return folderRepo.findOwned(folderId, userId);
  }

  async function assertFolderUsable(folderId, userId, projectId) {
    if (folderId === null || folderId === undefined || folderId === "none") {
      return null;
    }

    const folder = await folderRepo.findOwnedInProject(folderId.trim(), projectId, userId);
    if (!folder) {
      throw new FolderError(
        `Folder ${folderId} not found in project ${projectId}`,
        404,
        "NOT_FOUND"
      );
    }

    return folder;
  }

  async function validateAndAssertUsable(folderId, userId, projectId) {
    if (folderId === null || folderId === undefined) {
      return null;
    }
    const trimmed = typeof folderId === "string" ? folderId.trim() : String(folderId);
    if (!trimmed || ["none", "null", "undefined"].includes(trimmed.toLowerCase())) {
      return null;
    }

    if (!UUID_REGEX.test(trimmed)) {
      throw new FolderError("folderId must be a valid UUID", 400, "VALIDATION_ERROR");
    }

    await assertFolderUsable(trimmed, userId, projectId);
    return trimmed;
  }

  async function getSubtreeFolderIds({ folderId, projectId, userId } = {}) {
    if (!folderId) return [];
    const cleanFolderId = String(folderId).trim();
    if (!cleanFolderId) return [];
    if (!projectId || !folderRepo || typeof folderRepo.listByProject !== "function") {
      return [cleanFolderId];
    }

    const allProjectFolders = await folderRepo.listByProject(projectId, userId);
    const children = indexChildren(allProjectFolders || []);
    return [...collectDescendantIds(children, cleanFolderId)];
  }

  return {
    folderRepo,
    findOwned,
    assertFolderUsable,
    validateAndAssertUsable,
    getSubtreeFolderIds,
  };
}

export default createFolderQueryPort;
