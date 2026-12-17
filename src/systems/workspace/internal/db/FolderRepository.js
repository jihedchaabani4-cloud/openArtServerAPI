/**
 * System 8: Workspace — Folder Database Repository (Internal)
 *
 * Data access layer for hierarchical folder management.
 * Strictly scoped by user_id and project_id on all operations.
 */
import { encodeCursor, ValidationError } from "#shared";
import { getWorkspaceDbClient } from "./workspaceClient.js";
import { WorkspaceValidationError, WorkspaceUnauthorizedError } from "../errors.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function quotePostgrestValue(val) {
  const escaped = String(val).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function createInvalidCursorError() {
  const err = new ValidationError("invalid_cursor", "Invalid pagination cursor.", {
    statusCode: 400,
    context: { param: "cursor" },
  });
  err.param = "cursor";
  return err;
}

export class FolderRepository {
  constructor(client = null) {
    this.dbClient = client;
    this.tableName = "folders";
  }

  client() {
    return this.dbClient || getWorkspaceDbClient();
  }

  /**
   * Keyset-paginated folder listing for userId ordered by `position ASC, name ASC, id ASC`.
   * Supports optional `projectId` (user-wide when omitted) and optional `parentId`
   * (`"root"` / `null` -> `parent_id IS NULL`, UUID -> `parent_id = uuid`, `undefined` -> all).
   */
  async listPaginated({
    userId,
    projectId = null,
    parentId = undefined,
    limit = 50,
    decodedCursor = null,
  } = {}) {
    if (!userId) {
      return { items: [], hasMore: false, nextCursor: null };
    }

    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 50;

    let query = this.client()
      .from(this.tableName)
      .select("*")
      .eq("user_id", userId);

    if (projectId) {
      query = query.eq("project_id", projectId);
    }

    if (parentId === "root" || parentId === null) {
      query = query.is("parent_id", null);
    } else if (typeof parentId === "string" && parentId.trim().length > 0) {
      query = query.eq("parent_id", parentId.trim());
    }

    if (decodedCursor !== null && decodedCursor !== undefined) {
      const safeP = decodedCursor.p;
      const safeN = decodedCursor.n;
      const safeId = typeof decodedCursor.id === "string" ? decodedCursor.id.trim() : "";
      if (
        typeof safeP !== "number" ||
        !Number.isInteger(safeP) ||
        !Number.isSafeInteger(safeP) ||
        safeP < 0 ||
        typeof safeN !== "string" ||
        safeN.length < 1 ||
        safeN.length > 100 ||
        !UUID_RE.test(safeId)
      ) {
        throw createInvalidCursorError();
      }
      const quotedN = quotePostgrestValue(safeN);
      query = query.or(
        `position.gt.${safeP},and(position.eq.${safeP},name.gt.${quotedN}),and(position.eq.${safeP},name.eq.${quotedN},id.gt.${safeId})`
      );
    }

    query = query
      .order("position", { ascending: true })
      .order("name", { ascending: true })
      .order("id", { ascending: true })
      .limit(safeLimit + 1);

    const { data, error } = await query;
    if (error) throw error;

    const rows = data || [];
    const hasMore = rows.length > safeLimit;
    const items = hasMore ? rows.slice(0, safeLimit) : rows;
    const lastItem = hasMore && items.length > 0 ? items[items.length - 1] : null;
    const nextCursor =
      lastItem && lastItem.id && typeof lastItem.name === "string"
        ? encodeCursor({
            v: 1,
            p: Number.isInteger(lastItem.position) ? lastItem.position : 0,
            n: lastItem.name,
            id: lastItem.id,
          })
        : null;

    return { items, hasMore, nextCursor };
  }

  /**
   * Retrieves all folders belonging to a project owned by userId,
   * ordered hierarchically by position ASC, then name ASC.
   */
  async listByProject(projectId, userId) {
    if (!projectId || !userId) return [];
    const { data, error } = await this.client()
      .from(this.tableName)
      .select("*")
      .eq("project_id", projectId)
      .eq("user_id", userId)
      .order("position", { ascending: true })
      .order("name", { ascending: true });

    if (error) throw error;
    return data || [];
  }

  /**
   * Finds a folder by ID ensuring it belongs to the authenticated user.
   */
  async findOwned(folderId, userId) {
    if (!folderId || !userId) return null;
    const { data, error } = await this.client()
      .from(this.tableName)
      .select("*")
      .eq("id", folderId)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) throw error;
    return data || null;
  }

  /**
   * Finds a folder by ID scoped to both project_id and user_id.
   */
  async findOwnedInProject(folderId, projectId, userId) {
    if (!folderId || !projectId || !userId) return null;
    const { data, error } = await this.client()
      .from(this.tableName)
      .select("*")
      .eq("id", folderId)
      .eq("project_id", projectId)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) throw error;
    return data || null;
  }

  /**
   * Returns total number of folders in a project owned by userId.
   */
  async countByProject(projectId, userId) {
    if (!projectId || !userId) return 0;
    const { count, error } = await this.client()
      .from(this.tableName)
      .select("id", { count: "exact", head: true })
      .eq("project_id", projectId)
      .eq("user_id", userId);

    if (error) throw error;
    return count || 0;
  }

  /**
   * Creates a new folder scoped to project and user.
   */
  async create({ projectId, userId, parentId = null, name, color = null, description = null, position = 0 }) {
    if (!projectId || !userId || !name) {
      throw new WorkspaceValidationError("Missing required parameters for folder creation");
    }

    const { data, error } = await this.client()
      .from(this.tableName)
      .insert({
        project_id: projectId,
        user_id: userId,
        parent_id: parentId || null,
        name: String(name).trim(),
        color: color === null || color === undefined ? null : String(color).trim(),
        description: description === null || description === undefined ? null : String(description).trim(),
        position: Number.isInteger(position) ? position : 0,
      })
      .select()
      .single();

    if (error) throw error;
    return data;
  }

  /**
   * Updates an owned folder. Prevents mutating project_id or user_id.
   */
  async updateOwned(folderId, userId, patch = {}) {
    if (!folderId || !userId) return null;

    const updateData = {};
    if (patch.name !== undefined) {
      updateData.name = String(patch.name).trim();
    }
    if (patch.color !== undefined) {
      updateData.color = patch.color === null ? null : String(patch.color).trim();
    }
    if (patch.description !== undefined) {
      updateData.description = patch.description === null ? null : String(patch.description).trim();
    }
    if (patch.parentId !== undefined) {
      updateData.parent_id = patch.parentId;
    }
    if (patch.parent_id !== undefined) {
      updateData.parent_id = patch.parent_id;
    }
    if (patch.position !== undefined) {
      updateData.position = patch.position;
    }

    if (Object.keys(updateData).length === 0) {
      return this.findOwned(folderId, userId);
    }

    updateData.updated_at = new Date().toISOString();

    const { data, error } = await this.client()
      .from(this.tableName)
      .update(updateData)
      .eq("id", folderId)
      .eq("user_id", userId)
      .select()
      .maybeSingle();

    if (error) throw error;
    return data || null;
  }

  /**
   * Deletes an owned folder. Returns true if deleted, false if not found.
   */
  async deleteOwned(folderId, userId) {
    if (!folderId || !userId) return false;

    const { data, error } = await this.client()
      .from(this.tableName)
      .delete()
      .eq("id", folderId)
      .eq("user_id", userId)
      .select();

    if (error) throw error;
    return Boolean(data && data.length > 0);
  }

  /**
   * Returns a map of folderId -> direct active asset count for all folders in a project.
   */
  async countAssetsByFolder(projectId) {
    if (!projectId) return {};

    const { data, error } = await this.client()
      .from("assets")
      .select("id, folder_id")
      .eq("project_id", projectId)
      .not("folder_id", "is", null)
      .is("deleted_at", null);

    if (error) throw error;

    const counts = {};
    for (const row of data || []) {
      if (row.folder_id) {
        counts[row.folder_id] = (counts[row.folder_id] || 0) + 1;
      }
    }
    return counts;
  }

  /**
   * Returns a map of folderId -> direct active (non-trashed) asset count for the specified folder IDs.
   * Used by user-wide /v1/folders pagination and GET /v1/folders/:id hydration.
   */
  async countAssetsByFolderIds(folderIds = [], userId = null) {
    const cleanIds = [...new Set((Array.isArray(folderIds) ? folderIds : []).filter(Boolean))];
    if (cleanIds.length === 0) return {};

    let query = this.client()
      .from("assets")
      .select("id, folder_id")
      .in("folder_id", cleanIds)
      .is("deleted_at", null);

    if (userId) {
      query = query.eq("user_id", userId);
    }

    const { data, error } = await query;
    if (error) throw error;

    const counts = {};
    for (const row of data || []) {
      if (row.folder_id) {
        counts[row.folder_id] = (counts[row.folder_id] || 0) + 1;
      }
    }
    return counts;
  }

  /**
   * Counts child folders directly under the given parentId.
   */
  async countChildren(folderId, userId) {
    if (!folderId) return 0;
    let query = this.client()
      .from(this.tableName)
      .select("id", { count: "exact", head: true })
      .eq("parent_id", folderId);

    if (userId) {
      query = query.eq("user_id", userId);
    }

    const { count, error } = await query;
    if (error) throw error;
    return count || 0;
  }

  /**
   * Counts assets directly assigned to the given folderId.
   */
  async countAssetsIn(folderId, userId = null) {
    if (!folderId) return 0;
    let query = this.client()
      .from("assets")
      .select("id", { count: "exact", head: true })
      .eq("folder_id", folderId);

    if (userId) {
      query = query.eq("user_id", userId);
    }

    const { count, error } = await query;
    if (error) throw error;
    return count || 0;
  }

  findById() {
    throw new WorkspaceUnauthorizedError("Unscoped repository access is forbidden: userId required. Use findOwned().");
  }

  deleteById() {
    throw new WorkspaceUnauthorizedError("Unscoped repository access is forbidden: userId required. Use deleteOwned().");
  }

  delete() {
    throw new WorkspaceUnauthorizedError("Unscoped repository access is forbidden: userId required. Use deleteOwned().");
  }

  updateFields() {
    throw new WorkspaceUnauthorizedError("Unscoped repository access is forbidden: userId required. Use updateOwned().");
  }
}

export const folderRepository = new FolderRepository();
export default folderRepository;
