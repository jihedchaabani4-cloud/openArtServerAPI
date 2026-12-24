/**
 * In-memory relational boundary fake — does NOT prove Postgres SQL/RPC locking,
 * RLS, or FK cascades; see ADR-0020 for opt-in `test:integration`.
 *
 * Implements every repository, storage, auth, and vision LLM port accepted by
 * `createWorkspaceSystem({ db, storageService, auth, executeVisionLLM })`
 * with zero imports from `src/systems/<system>/internal/**` or `src/container.js`.
 */
import { randomUUID } from "node:crypto";
import { decodeCursor, encodeCursor, ValidationError } from "#shared";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IN_FLIGHT_STATUSES = new Set(["processing", "pending", "queued", "uploading", "in_progress", "starting"]);
const FAILABLE_STATUSES = new Set(["processing", "pending"]);
const CHAR_ROLES = new Set(["sheet", "detail"]);
const ASSET_ROLES = new Set(["original", "output", "edit"]);
const PROFILE_KEYS = ["archetype", "gender", "style", "traits", "keywords", "guidelines"];
const META_KEYS = new Set(["width", "height", "duration_ms", "fps", "has_audio", "codec", "thumbnail_url", "aspect_ratio", "sample_rate", "channels"]);
const EXTRA_META_COPY = ["duration_ms", "fps", "has_audio", "codec", "thumbnail_url", "aspect_ratio", "sample_rate", "channels"];
const ALLOWED_FOLDERS = new Set([
  "uploads", "video_uploads", "audio_uploads", "audio_outputs", "thumbnails", "exports",
  "element-references", "element-sheets", "character-sheets", "character-details", "avatars", "video-references",
]);
const STORAGE_BASE_URL = "https://storage.test/object/public";

const clone = (v) => (v == null ? v : structuredClone(v));
const isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const dbErr = (code, message, statusCode = 400, hint = null) =>
  Object.assign(new Error(message), { code, statusCode, ...(hint ? { hint } : {}) });
const pickId = (a, b) => a || b || null;
const badCursor = () => Object.assign(new ValidationError("invalid_cursor", "Invalid pagination cursor.", { statusCode: 400, context: { param: "cursor" } }), { param: "cursor" });
const normAssetRole = (raw, fallback = "output") => (ASSET_ROLES.has(String(raw || "").trim().toLowerCase()) ? String(raw).trim().toLowerCase() : fallback);

function projectRow(row, select) {
  if (!row || !select || select === "*") return clone(row);
  const cols = String(select).split(",").map((s) => s.trim()).filter(Boolean);
  if (cols.some((c) => c.includes("(") || c === "*")) return clone(row);
  return Object.fromEntries(cols.filter((c) => c in row).map((c) => [c, clone(row[c])]));
}

function normMedia(row) {
  if (!row) return null;
  const meta = isObj(row.metadata) ? { ...row.metadata } : {};
  const out = { ...row, metadata: meta, width: meta.width ?? null, height: meta.height ?? null };
  for (const k of EXTRA_META_COPY) if (out[k] === undefined && meta[k] !== undefined) out[k] = meta[k];
  return out;
}

function normAsset(row) {
  if (!row) return null;
  const src = String(row.source_type || "generation").trim().toLowerCase() === "upload" ? "upload" : "generation";
  return { ...row, asset_id: row.id, workflow_id: row.id, source_type: src, workflow_type: src.toUpperCase(), metadata: isObj(row.metadata) ? { ...row.metadata } : {} };
}

function normChar(row) {
  if (!row) return null;
  const p = isObj(row.profile) ? { ...row.profile } : {};
  return {
    ...row, profile: p, title: row.name, character_info: row.description ?? null,
    archetype: p.archetype ?? null, gender: p.gender ?? null, style: p.style ?? "Realistic",
    traits: p.traits ?? {}, keywords: p.keywords ?? [], guidelines: p.guidelines ?? null,
  };
}

function cmpDesc(a, b, tsKey) {
  const diff = (Date.parse(b[tsKey] || "") || 0) - (Date.parse(a[tsKey] || "") || 0);
  return diff !== 0 ? diff : String(b.id || "").localeCompare(String(a.id || ""));
}

function paginateDesc(rows, tsKey, limit, cursor, mapFn = clone) {
  if (cursor != null) {
    if (!isObj(cursor) || typeof cursor.t !== "string" || Number.isNaN(Date.parse(cursor.t)) || !UUID_RE.test(String(cursor.id || ""))) throw badCursor();
  }
  const safeLimit = Number.isInteger(Number(limit)) ? Math.max(1, Math.min(100, Number(limit))) : 20;
  const ct = cursor ? Date.parse(cursor.t) : null;
  const filtered = rows
    .filter((r) => !cursor || ((Date.parse(r[tsKey] || "") || 0) < ct || ((Date.parse(r[tsKey] || "") || 0) === ct && String(r.id || "") < String(cursor.id))))
    .sort((a, b) => cmpDesc(a, b, tsKey));
  const hasMore = filtered.length > safeLimit;
  const items = (hasMore ? filtered.slice(0, safeLimit) : filtered).map(mapFn);
  const last = items[items.length - 1];
  return { items, hasMore, nextCursor: hasMore && last?.[tsKey] && last?.id ? encodeCursor({ v: 1, t: last[tsKey], id: last.id }) : null };
}

function createStorageService(bucketName = "generated_images") {
  const objects = new Map();
  const cleanKey = (p) => String(p || "").replace(/^\/+/, "");
  const extractKey = (url) => {
    if (!url || typeof url !== "string") return null;
    if (!/^https?:\/\//.test(url)) return cleanKey(url);
    for (const marker of ["/object/public/", "/public/"]) {
      const idx = url.indexOf(marker);
      if (idx !== -1) return url.slice(idx + marker.length).split("/").slice(1).join("/");
    }
    const bIdx = url.indexOf(`/${bucketName}/`);
    return bIdx !== -1 ? url.slice(bIdx + bucketName.length + 2) || null : null;
  };
  const validateFolder = (folder) => {
    const seg = String(folder ?? "").trim();
    if (!seg) return "uploads";
    if (!ALLOWED_FOLDERS.has(seg)) throw dbErr("STORAGE_VALIDATION_ERROR", `Invalid storage folder "${seg}".`, 400);
    return seg;
  };
  return {
    bucketName, objects, validateFolder, extractKey, extractStoragePath: extractKey,
    buildKey: ({ userId, folder = "uploads", filename } = {}) => `${String(userId || "anonymous").replace(/[^a-zA-Z0-9_-]/g, "")}/${validateFolder(folder)}/${filename}`,
    async upload(path, payload, options = {}) {
      const key = cleanKey(path);
      const buffer = Buffer.isBuffer(payload) ? Buffer.from(payload)
        : typeof payload === "string" ? Buffer.from(payload.includes(",") ? payload.split(",")[1] : payload, "base64")
        : Buffer.from(payload || []);
      objects.set(key, { key, buffer, size: buffer.length, contentType: options.contentType || "application/octet-stream", uploadedAt: new Date().toISOString() });
      return `${STORAGE_BASE_URL}/${bucketName}/${key}`;
    },
    async download(path) { const e = objects.get(cleanKey(path)); return e ? Buffer.from(e.buffer) : null; },
    async head(path) { const e = objects.get(cleanKey(path)); return e ? { key: e.key, size: e.size, contentType: e.contentType, uploadedAt: e.uploadedAt } : null; },
    async getPublicUrl(path) { return `${STORAGE_BASE_URL}/${bucketName}/${cleanKey(path)}`; },
    async getSignedUrl(path, expiresInSec = 3600) { return `${STORAGE_BASE_URL}/${bucketName}/${cleanKey(path)}?token=fake&exp=${Date.now() + expiresInSec * 1000}`; },
    async delete(path) { objects.delete(cleanKey(path)); },
    async deleteFiles(paths = []) {
      const unique = [...new Set((paths || []).map(cleanKey).filter(Boolean))];
      for (const k of unique) objects.delete(k);
      return { deletedCount: unique.length, failures: [] };
    },
    async deleteByUrl(url) { const k = extractKey(url); if (k) objects.delete(k); },
  };
}

function createAuthPort({ currentUser = null, tokens = {}, allowTestUserHeader = true, rateLimit = null } = {}) {
  let activeUser = currentUser ? { ...currentUser } : null;
  let rateLimitFactory = typeof rateLimit === "function" ? rateLimit : null;
  const tokenMap = new Map(Object.entries(tokens));
  const initialUser = activeUser ? { ...activeUser } : null;
  const initialTokens = [...tokenMap.entries()];
  const reject401 = (req, res, code, message) =>
    res.status(401).json({ error: { type: "authentication_error", code, message, retryable: false, request_id: req.id ?? null } });

  return {
    setCurrentUser: (user) => { activeUser = user ? { ...user } : null; },
    registerToken: (token, user) => { tokenMap.set(token, { ...user }); },
    setRateLimit: (fn) => { rateLimitFactory = typeof fn === "function" ? fn : null; },
    reset() {
      activeUser = initialUser ? { ...initialUser } : null;
      tokenMap.clear();
      for (const [k, v] of initialTokens) tokenMap.set(k, { ...v });
      rateLimitFactory = typeof rateLimit === "function" ? rateLimit : null;
    },
    requireAuth(req, res, next) {
      const hdr = req.headers?.authorization || "";
      if (hdr.startsWith("Bearer ")) {
        const user = tokenMap.get(hdr.slice(7).trim());
        if (user) { req.user = { ...user }; return next(); }
        return reject401(req, res, "invalid_token", "Invalid bearer token.");
      }
      const testUid = allowTestUserHeader ? req.headers?.["x-test-user-id"] : null;
      if (typeof testUid === "string" && testUid.trim()) {
        req.user = { id: testUid.trim(), email: `${testUid.trim()}@test.local` };
        return next();
      }
      if (activeUser) { req.user = { ...activeUser }; return next(); }
      return reject401(req, res, "unauthorized", "Authentication required.");
    },
    rateLimit: (policy) => (req, res, next) => (rateLimitFactory ? rateLimitFactory(policy)(req, res, next) : next()),
  };
}

export function createInMemoryWorkspaceFake({
  seed = {},
  auth: authOptions = {},
  executeVisionLLM = null,
  bucketName = "generated_images",
} = {}) {
  const tables = {
    projects: new Map(), folders: new Map(), media: new Map(),
    assets: new Map(), assetMedia: [], characters: new Map(), characterMedia: [], elements: new Map(), elementMedia: [],
  };
  let clockMs = Date.UTC(2026, 0, 1);
  const nextIso = () => new Date((clockMs += 1)).toISOString();
  const storageService = createStorageService(bucketName);
  const auth = createAuthPort(authOptions);

  const countLinks = (mediaId) =>
    tables.assetMedia.filter((r) => r.media_id === mediaId).length +
    tables.characterMedia.filter((r) => r.media_id === mediaId).length +
    tables.elementMedia.filter((r) => r.media_id === mediaId).length;

  const reapIfOrphan = (mediaId) => {
    const remainingLinks = countLinks(mediaId);
    if (remainingLinks > 0) return { deleted: false, isOrphan: false, remainingLinks, storageUrl: null };
    const row = tables.media.get(mediaId);
    if (row) tables.media.delete(mediaId);
    return { deleted: Boolean(row), isOrphan: true, remainingLinks: 0, storageUrl: row?.url || null };
  };

  const withThumb = (p) => {
    if (!p) return null;
    const latest = [...tables.media.values()]
      .filter((m) => m.project_id === p.id && typeof m.url === "string" && m.url.trim() && String(m.status || "").toLowerCase() !== "failed")
      .sort((a, b) => cmpDesc(a, b, "create_time"))[0];
    return { ...clone(p), thumbnail_url: latest?.url || null };
  };

  const joinMedia = (link, extra = {}) => {
    const m = tables.media.get(link.media_id) || null;
    const mm = isObj(m?.metadata) ? m.metadata : {};
    const lm = isObj(link.metadata) ? link.metadata : {};
    const out = {
      ...(m ? clone(m) : {}), width: mm.width ?? null, height: mm.height ?? null, mediaMetadata: clone(mm),
      id: m?.id || link.media_id, link_id: link.id, media_id: link.media_id, mediaId: link.media_id,
      metadata: Object.keys(lm).length ? { ...clone(mm), ...clone(lm) } : clone(mm), created_at: link.created_at, ...extra,
    };
    for (const k of EXTRA_META_COPY) if (out[k] === undefined && mm[k] !== undefined) out[k] = mm[k];
    return out;
  };

  const joinAssetLink = (l) => joinMedia(l, {
    linkMetadata: clone(l.metadata || {}), assetMediaMetadata: clone(l.metadata || {}),
    asset_id: l.asset_id, assetId: l.asset_id, workflow_id: l.asset_id, workflowId: l.asset_id,
    version_number: l.version_number, versionNumber: l.version_number,
    parent_media_id: l.parent_media_id ?? null, parentMediaId: l.parent_media_id ?? null,
    role: l.role, mediaRole: l.role, is_primary: Boolean(l.is_primary), isPrimary: Boolean(l.is_primary),
  });

  const nextVer = (assetId) => tables.assetMedia.reduce((max, r) => (r.asset_id === assetId ? Math.max(max, Number(r.version_number || 0)) : max), 0) + 1;
  const packProfile = (payload, prev = {}) => {
    const next = { ...clone(prev), ...(isObj(payload.profile) ? clone(payload.profile) : {}) };
    for (const k of PROFILE_KEYS) if (payload[k] !== undefined) next[k] = clone(payload[k]);
    if (payload.more_details !== undefined) next.traits = { ...(isObj(next.traits) ? next.traits : {}), more_details: clone(payload.more_details) };
    return next;
  };
  const resolveTsCursor = (decodedCursor, cursor) =>
    decodedCursor && isObj(decodedCursor) ? decodedCursor : (typeof cursor === "string" && cursor.trim() ? decodeCursor(cursor.trim(), { mode: "timestamp" }) : null);
  const ownerJoin = (rec) => {
    if (!rec) return null;
    const p = rec.project_id ? tables.projects.get(rec.project_id) : null;
    return { id: rec.id, project: p ? { user_id: p.user_id } : null };
  };
  const unlinkFrom = (key, matchFn, flagKey = null) => {
    let flagged = false;
    const before = tables[key].length;
    tables[key] = tables[key].filter((l) => {
      if (!matchFn(l)) return true;
      if (flagKey && l[flagKey]) flagged = true;
      return false;
    });
    return { removed: before - tables[key].length, flagged };
  };

  const projects = {
    async ensureDefaultProject(userId) {
      if (!userId) throw dbErr("VALIDATION_ERROR", "User ID is required", 400);
      const found = [...tables.projects.values()].find((p) => p.user_id === userId && p.is_default === true);
      if (found) return clone(found);
      const row = { id: randomUUID(), user_id: userId, project_name: "Untitled Project", is_default: true, create_time: nextIso() };
      tables.projects.set(row.id, row);
      return clone(row);
    },
    async findDefaultByUser(userId) { return clone([...tables.projects.values()].find((p) => p.user_id === userId && p.is_default === true) || null); },
    async findById(id, select = "*") { return projectRow(tables.projects.get(id) || null, select); },
    async findOwnedProject(id, userId) { const p = tables.projects.get(id); return p && p.user_id === userId ? clone(p) : null; },
    async findOwnedWithThumbnail(id, userId) { const p = tables.projects.get(id); return p && p.user_id === userId ? withThumb(p) : null; },
    async findProjectsWithThumbnails(userId) { return [...tables.projects.values()].filter((p) => p.user_id === userId).sort((a, b) => cmpDesc(a, b, "create_time")).map(withThumb); },
    async listPaginated({ userId, limit = 20, decodedCursor = null } = {}) {
      if (!userId) return { items: [], hasMore: false, nextCursor: null };
      return paginateDesc([...tables.projects.values()].filter((p) => p.user_id === userId), "create_time", limit, decodedCursor, withThumb);
    },
    async insertProject({ projectName, userId }) {
      const row = { id: randomUUID(), user_id: userId, project_name: projectName, is_default: false, create_time: nextIso() };
      tables.projects.set(row.id, row);
      return clone(row);
    },
    async createProject({ name, userId = null }) { return this.insertProject({ projectName: name, userId }); },
    async updateProjectName(id, userId, projectName) {
      const p = tables.projects.get(id);
      if (!p || p.user_id !== userId) throw dbErr("PGRST116", "Project not found", 404);
      p.project_name = projectName;
      return clone(p);
    },
    async updateFields(id, fields) {
      const p = tables.projects.get(id);
      if (!p) throw dbErr("PGRST116", "Project not found", 404);
      return clone(Object.assign(p, clone(fields)));
    },
    async deleteOwnedProject(id, userId) {
      // Simulated FK ON DELETE CASCADE (real cascade lives in Postgres schema).
      const p = tables.projects.get(id);
      if (!p || p.user_id !== userId) return false;
      tables.projects.delete(id);
      const dropByProject = (map) => {
        const ids = new Set();
        for (const [k, v] of map) if (v.project_id === id) { ids.add(k); map.delete(k); }
        return ids;
      };
      dropByProject(tables.folders);
      const aIds = dropByProject(tables.assets);
      const cIds = dropByProject(tables.characters);
      const eIds = dropByProject(tables.elements);
      const mIds = dropByProject(tables.media);
      tables.assetMedia = tables.assetMedia.filter((l) => !aIds.has(l.asset_id) && !mIds.has(l.media_id));
      tables.characterMedia = tables.characterMedia.filter((l) => !cIds.has(l.character_id) && !mIds.has(l.media_id));
      tables.elementMedia = tables.elementMedia.filter((l) => !eIds.has(l.element_id) && !mIds.has(l.media_id));
      return true;
    },
    async delete(id) { const p = tables.projects.get(id); return p ? this.deleteOwnedProject(id, p.user_id) : true; },
    async deleteById(id) { return this.delete(id); },
    async findAll() { return [...tables.projects.values()].sort((a, b) => cmpDesc(a, b, "create_time")).map(clone); },
    async findByUser(userId, projectId = null) {
      return [...tables.projects.values()].filter((p) => p.user_id === userId && (!projectId || p.id === projectId)).map((p) => ({ id: p.id, user_id: p.user_id }));
    },
    async findMostRecentForUser(userId) {
      const row = [...tables.projects.values()].filter((p) => p.user_id === userId).sort((a, b) => cmpDesc(a, b, "create_time"))[0];
      return row ? { id: row.id, user_id: row.user_id } : null;
    },
  };

  const folders = {
    async listPaginated({ userId, projectId = null, parentId = undefined, limit = 50, decodedCursor = null } = {}) {
      if (!userId) return { items: [], hasMore: false, nextCursor: null };
      const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 50;
      let rows = [...tables.folders.values()].filter((f) => f.user_id === userId && (!projectId || f.project_id === projectId));
      if (parentId === "root" || parentId === null) rows = rows.filter((f) => f.parent_id == null);
      else if (typeof parentId === "string" && parentId.trim()) rows = rows.filter((f) => f.parent_id === parentId.trim());
      if (decodedCursor != null) {
        const { p, n, id } = decodedCursor;
        if (!Number.isSafeInteger(p) || p < 0 || typeof n !== "string" || !n.length || !UUID_RE.test(String(id || ""))) throw badCursor();
        rows = rows.filter((f) => f.position > p || (f.position === p && (f.name > n || (f.name === n && f.id > id))));
      }
      rows.sort((a, b) => (a.position - b.position) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      const hasMore = rows.length > safeLimit;
      const items = (hasMore ? rows.slice(0, safeLimit) : rows).map(clone);
      const last = items[items.length - 1];
      return { items, hasMore, nextCursor: hasMore && last ? encodeCursor({ v: 1, p: last.position, n: last.name, id: last.id }) : null };
    },
    async listByProject(projectId, userId) {
      return [...tables.folders.values()].filter((f) => f.project_id === projectId && f.user_id === userId).sort((a, b) => (a.position - b.position) || a.name.localeCompare(b.name)).map(clone);
    },
    async findOwned(id, userId) { const f = tables.folders.get(id); return f && f.user_id === userId ? clone(f) : null; },
    async findOwnedInProject(id, projectId, userId) { const f = tables.folders.get(id); return f && f.user_id === userId && f.project_id === projectId ? clone(f) : null; },
    async countByProject(projectId, userId) { return [...tables.folders.values()].filter((f) => f.project_id === projectId && f.user_id === userId).length; },
    async countChildren(id, userId) { return [...tables.folders.values()].filter((f) => f.parent_id === id && (!userId || f.user_id === userId)).length; },
    async create({ projectId, userId, parentId = null, name, color = null, description = null, position = 0 }) {
      if (!projectId || !userId || !name) throw dbErr("VALIDATION_ERROR", "Missing required folder fields", 400);
      const parent = parentId ? tables.folders.get(parentId) : null;
      if (parentId && (!parent || parent.project_id !== projectId || parent.user_id !== userId)) throw dbErr("23503", "Parent folder not found in project", 404);
      const cleanName = String(name).trim();
      if ([...tables.folders.values()].some((f) => f.project_id === projectId && (f.parent_id || null) === (parentId || null) && f.name.toLowerCase() === cleanName.toLowerCase())) {
        throw dbErr("23505", `Folder name "${cleanName}" already exists`, 409);
      }
      const now = nextIso();
      const row = { id: randomUUID(), project_id: projectId, user_id: userId, parent_id: parentId || null, name: cleanName, color: color == null ? null : String(color).trim(), description: description == null ? null : String(description).trim(), position: Number.isInteger(position) ? position : 0, created_at: now, updated_at: now };
      tables.folders.set(row.id, row);
      return clone(row);
    },
    async updateOwned(id, userId, patch = {}) {
      const f = tables.folders.get(id);
      if (!f || f.user_id !== userId) return null;
      const nextParent = patch.parentId !== undefined ? patch.parentId : patch.parent_id !== undefined ? patch.parent_id : f.parent_id;
      if (nextParent) {
        const parent = tables.folders.get(nextParent);
        if (!parent || parent.project_id !== f.project_id || parent.user_id !== userId) throw dbErr("23503", "Parent folder not found in project", 404);
      }
      const nextName = patch.name !== undefined ? String(patch.name).trim() : f.name;
      if ([...tables.folders.values()].some((o) => o.id !== id && o.project_id === f.project_id && (o.parent_id || null) === (nextParent || null) && o.name.toLowerCase() === nextName.toLowerCase())) {
        throw dbErr("23505", `Folder name "${nextName}" already exists`, 409);
      }
      Object.assign(f, {
        name: nextName, parent_id: nextParent || null, updated_at: nextIso(),
        ...(patch.color !== undefined ? { color: patch.color === null ? null : String(patch.color).trim() } : {}),
        ...(patch.description !== undefined ? { description: patch.description === null ? null : String(patch.description).trim() } : {}),
        ...(patch.position !== undefined ? { position: patch.position } : {}),
      });
      return clone(f);
    },
    async deleteOwned(id, userId) {
      const f = tables.folders.get(id);
      if (!f || f.user_id !== userId) return false;
      for (const a of tables.assets.values()) if (a.folder_id === id) a.folder_id = null;
      for (const c of tables.folders.values()) if (c.parent_id === id) c.parent_id = null;
      return tables.folders.delete(id);
    },
  };

  const media = {
    async createMedia({ id, project_id = null, user_id, userId, step_id = "upload", url = null, width, height, media_type, mime_type, file_size, metadata, status, ...extra } = {}) {
      const isAudio = media_type === "audio" || (typeof mime_type === "string" && mime_type.toLowerCase().startsWith("audio/"));
      const meta = isObj(metadata) ? { ...metadata } : {};
      if (isAudio) { if (!(Number(meta.width) > 0)) delete meta.width; if (!(Number(meta.height) > 0)) delete meta.height; }
      else { meta.width = width ? Number(width) : (Number(meta.width) > 0 ? Number(meta.width) : 1024); meta.height = height ? Number(height) : (Number(meta.height) > 0 ? Number(meta.height) : 1024); }
      for (const [k, v] of Object.entries(extra)) if (META_KEYS.has(k) && v !== undefined) meta[k] = v;
      const row = {
        id: id || randomUUID(), project_id, user_id: (user_id !== undefined ? user_id : userId) ?? null, step_id, url,
        media_type: media_type ?? null, mime_type: mime_type ?? null, file_size: file_size ?? null, metadata: meta,
        status: status ?? (url ? "success" : "pending"), error_message: extra.error_message ?? null,
        generation_config: clone(extra.generation_config ?? null), create_time: extra.create_time || extra.created_at || nextIso(),
      };
      tables.media.set(row.id, row);
      return normMedia(clone(row));
    },
    async findById(id, select = "*") { return projectRow(normMedia(clone(tables.media.get(id) || null)), select); },
    async findByIds(ids = []) { return ids.map((id) => normMedia(clone(tables.media.get(id)))).filter(Boolean); },
    async findByUrl(url) { return normMedia(clone([...tables.media.values()].find((m) => m.url === url) || null)); },
    async findByProject(projectId, limit = 30, offset = 0) {
      return [...tables.media.values()].filter((m) => m.project_id === projectId).sort((a, b) => cmpDesc(a, b, "create_time")).slice(offset, offset + limit).map((r) => normMedia(clone(r)));
    },
    async findByProjectAll(projectId) { return [...tables.media.values()].filter((m) => m.project_id === projectId).sort((a, b) => cmpDesc(a, b, "create_time")).map((r) => normMedia(clone(r))); },
    async listAll({ projectId = null, limit = 500 } = {}) { return [...tables.media.values()].filter((m) => !projectId || m.project_id === projectId).slice(0, limit).map((m) => ({ id: m.id, url: m.url, project_id: m.project_id })); },
    async listPaginated({ userId, projectId = null, mediaType = null, status = null, limit = 20, decodedCursor = null } = {}) {
      if (!userId) return { items: [], hasMore: false, nextCursor: null };
      const rows = [...tables.media.values()].filter((m) => m.user_id === userId && (!projectId || m.project_id === projectId) && (!mediaType || m.media_type === mediaType) && (!status || m.status === status));
      return paginateDesc(rows, "create_time", limit, decodedCursor, (r) => normMedia(clone(r)));
    },
    async updateFields(id, fields = {}) {
      const row = tables.media.get(id);
      if (!row) throw dbErr("PGRST116", `Media ${id} not found`, 404);
      const mp = isObj(fields.metadata) ? { ...fields.metadata } : {};
      for (const [k, v] of Object.entries(fields)) {
        if (k === "metadata") continue;
        if (META_KEYS.has(k)) { if (v !== undefined) mp[k] = v; } else row[k] = clone(v);
      }
      if (fields.metadata !== undefined || Object.keys(mp).length) row.metadata = { ...row.metadata, ...mp };
      return normMedia(clone(row));
    },
    async updateMedia(id, fields) { return this.updateFields(id, fields); },
    async delete(id) {
      tables.media.delete(id);
      tables.assetMedia = tables.assetMedia.filter((l) => l.media_id !== id);
      tables.characterMedia = tables.characterMedia.filter((l) => l.media_id !== id);
      tables.elementMedia = tables.elementMedia.filter((l) => l.media_id !== id);
    },
    async deleteById(id) { return this.delete(id); },
    async reapIfOrphan(mediaId) { return mediaId ? reapIfOrphan(mediaId) : { deleted: false, isOrphan: false, remainingLinks: 0, storageUrl: null }; },
    async failPendingMediaByIds(ids = [], errorMessage = "Generation failed") {
      return [...new Set(ids.filter(Boolean))].map((id) => tables.media.get(id)).filter((r) => r && FAILABLE_STATUSES.has(r.status)).map((r) => {
        r.status = "failed"; r.error_message = errorMessage || "Generation failed"; return normMedia(clone(r));
      });
    },
    async failMediaIfNotSuccess(id, errorMessage = "Generation failed") {
      const r = tables.media.get(id);
      if (!r || r.status === "success") return null;
      r.status = "failed"; r.error_message = errorMessage || "Generation failed";
      return normMedia(clone(r));
    },
    async findStalePlaceholders(cutoffIso) {
      if (!cutoffIso) return [];
      const ms = Date.parse(cutoffIso);
      return [...tables.media.values()].filter((m) => FAILABLE_STATUSES.has(m.status) && Date.parse(m.create_time) < ms).map((m) => ({ id: m.id, status: m.status, create_time: m.create_time, project_id: m.project_id }));
    },
    async findStalePending(cutoffIso) { return this.findStalePlaceholders(cutoffIso); },
    async hasInFlightMediaByProjectId(projectId) { return [...tables.media.values()].some((m) => m.project_id === projectId && IN_FLIGHT_STATUSES.has(String(m.status || "").toLowerCase())); },
    async findOwnerByMediaId(id) { const m = tables.media.get(id); return m?.project_id ? (tables.projects.get(m.project_id)?.user_id || null) : (m?.user_id || null); },
    async findMediaOwnershipRecord(id) { return ownerJoin(tables.media.get(id)); },
  };

  const assets = {
    async findById(id, select = "*") { return projectRow(normAsset(clone(tables.assets.get(id) || null)), select); },
    async createAsset(d = {}) {
      const src = String(d.source_type || d.sourceType || d.workflow_type || d.workflowType || "generation").toLowerCase() === "upload" ? "upload" : "generation";
      const row = {
        id: d.id || randomUUID(), project_id: d.project_id || null, user_id: d.user_id || null, folder_id: d.folder_id || null,
        display_name: d.display_name || "Untitled Asset", source_type: src, source_asset_id: d.source_asset_id ?? d.sourceAssetId ?? null,
        favorited: Boolean(d.favorited), metadata: isObj(d.metadata) ? clone(d.metadata) : {}, deleted_at: null, create_time: d.create_time || d.created_at || nextIso(),
      };
      tables.assets.set(row.id, row);
      return normAsset(clone(row));
    },
    async updateFields(id, fields = {}) {
      const r = tables.assets.get(id);
      if (!r) throw dbErr("PGRST116", `Asset ${id} not found`, 404);
      return normAsset(clone(Object.assign(r, clone(fields))));
    },
    async updateById(id, patch) { return this.updateFields(id, patch); },
    async deleteById(id) {
      tables.assets.delete(id);
      tables.assetMedia = tables.assetMedia.filter((l) => l.asset_id !== id);
    },
    async findOwnershipById(id) { return ownerJoin(tables.assets.get(id)); },
    async findOwnershipByIds(ids = []) { return ids.filter(Boolean).map((id) => ownerJoin(tables.assets.get(id))).filter(Boolean); },
    async findFavoritedByIds(ids = []) { return ids.map((id) => tables.assets.get(id)).filter(Boolean).map((a) => ({ id: a.id, favorited: Boolean(a.favorited) })); },
    async bulkUpdateFavorited(ids = [], fav = false) { return ids.map((id) => tables.assets.get(id)).filter(Boolean).map((a) => ({ id: a.id, favorited: (a.favorited = Boolean(fav)) })); },
    async updatePrimaryMedia(assetId, mediaId) {
      if (!assetId) return null;
      for (const l of tables.assetMedia) if (l.asset_id === assetId) l.is_primary = Boolean(mediaId && l.media_id === mediaId);
      if (mediaId && !tables.assetMedia.some((l) => l.asset_id === assetId && l.media_id === mediaId)) return assetMedia.linkMedia({ assetId, mediaId, role: "output", is_primary: true });
      return { asset_id: assetId, media_id: mediaId || null, is_primary: Boolean(mediaId) };
    },
    async conditionalRestorePrimaryMedia({ assetId, workflowId, expectedPrimaryMediaId, restorePrimaryMediaId }) {
      const id = pickId(assetId, workflowId);
      const cur = await this.getPrimaryMedia(id);
      if (!cur || cur.id !== expectedPrimaryMediaId) return { assetId: id, workflowId: id, updated: false, data: [] };
      await this.updatePrimaryMedia(id, restorePrimaryMediaId || null);
      return { assetId: id, workflowId: id, updated: true, data: [{ id, primary_media_id: restorePrimaryMediaId || null }] };
    },
    async getPrimaryMedia(assetId) {
      const l = tables.assetMedia.find((x) => x.asset_id === assetId && x.is_primary === true);
      const m = l ? tables.media.get(l.media_id) : null;
      return m ? { id: m.id, url: m.url, asset_id: assetId, assetId, workflow_id: assetId, workflowId: assetId, version_number: l.version_number, parent_media_id: l.parent_media_id, role: l.role, is_primary: true, isPrimary: true } : null;
    },
    async getPrimaryMediaUrl(assetId) { return (await this.getPrimaryMedia(assetId))?.url || null; },
    async findByProject(projectId, { partitioned = false } = {}) {
      const rows = [...tables.assets.values()].filter((a) => a.project_id === projectId).sort((a, b) => cmpDesc(a, b, "create_time")).map((r) => normAsset(clone(r)));
      return partitioned ? { active: rows.filter((a) => !a.deleted_at), trashed: rows.filter((a) => Boolean(a.deleted_at)) } : rows.filter((a) => !a.deleted_at);
    },
    async findByProjectsPaginated(projectIds = [], { limit = 30, offset = 0 } = {}) {
      const rows = [...tables.assets.values()].filter((a) => projectIds.includes(a.project_id) && !a.deleted_at).sort((a, b) => cmpDesc(a, b, "create_time"));
      return { workflows: rows.slice(offset, offset + limit).map((r) => normAsset(clone(r))), total: rows.length };
    },
    async findByIdInProjects(id, projectIds = []) { const a = tables.assets.get(id); return a && !a.deleted_at && projectIds.includes(a.project_id) ? normAsset(clone(a)) : null; },
    async updateFolderId(id, folderId, userId, projectId) {
      const a = tables.assets.get(id);
      if (!a || a.project_id !== projectId) throw dbErr("PGRST116", `Asset ${id} not found in project ${projectId}`, 404);
      if (folderId !== null && (!tables.folders.get(folderId) || tables.folders.get(folderId).project_id !== projectId)) throw dbErr("23503", `Folder ${folderId} not found in project ${projectId}`, 404);
      Object.assign(a, { folder_id: folderId, user_id: userId });
      return normAsset(clone(a));
    },
    async listIdsByFolderIds({ folderIds = [], projectId, userId } = {}) {
      if (!projectId || !userId || !folderIds.length) return [];
      const set = new Set(folderIds);
      return [...tables.assets.values()].filter((a) => a.project_id === projectId && set.has(a.folder_id)).map((a) => a.id);
    },
    async clearFolderIds({ assetIds = [], workflowIds = [], folderIds = [], projectId } = {}) {
      const aSet = new Set([...assetIds, ...workflowIds].filter(Boolean));
      const fSet = new Set(folderIds.filter(Boolean));
      return [...tables.assets.values()].filter((a) => a.project_id === projectId && aSet.has(a.id) && fSet.has(a.folder_id)).map((a) => { a.folder_id = null; return a.id; });
    },
    async countAssetsByFolder(projectId) {
      const c = {};
      for (const a of tables.assets.values()) if (a.project_id === projectId && a.folder_id && !a.deleted_at) c[a.folder_id] = (c[a.folder_id] || 0) + 1;
      return c;
    },
    async countAssetsByFolderIds(folderIds = [], userId = null) {
      const set = new Set(folderIds.filter(Boolean));
      const c = {};
      for (const a of tables.assets.values()) if (set.has(a.folder_id) && !a.deleted_at && (!userId || a.user_id === userId)) c[a.folder_id] = (c[a.folder_id] || 0) + 1;
      return c;
    },
    async countAssetsIn(folderId, userId = null) { return [...tables.assets.values()].filter((a) => a.folder_id === folderId && (!userId || a.user_id === userId)).length; },
    async softDeleteAssets({ assetIds = null, workflowIds = null, userId = null } = {}) {
      const ids = new Set((assetIds || workflowIds || []).map((id) => String(id || "").trim()).filter(Boolean));
      return [...tables.assets.values()].filter((a) => ids.has(a.id) && a.deleted_at === null && (!userId || a.user_id === userId)).map((a) => {
        a.deleted_at = nextIso();
        return { id: a.id, asset_id: a.id, workflow_id: a.id, deleted_at: a.deleted_at, project_id: a.project_id, user_id: a.user_id };
      });
    },
    async softDeleteAsset({ assetId = null, workflowId = null, userId = null } = {}) { return (await this.softDeleteAssets({ assetIds: [pickId(assetId, workflowId)], userId }))[0] || null; },
    async restoreAsset({ assetId = null, workflowId = null, userId } = {}) {
      const a = tables.assets.get(String(pickId(assetId, workflowId) || "").trim());
      if (!a || !userId || a.user_id !== userId || !a.deleted_at) return null;
      a.deleted_at = null;
      return { id: a.id, asset_id: a.id, workflow_id: a.id };
    },
    async restoreAssets({ assetIds = null, workflowIds = null, userId } = {}) {
      if (!userId) return [];
      const raw = Array.isArray(assetIds) ? assetIds : Array.isArray(workflowIds) ? workflowIds : null;
      const filter = raw ? new Set(raw.map((id) => String(id || "").trim()).filter(Boolean)) : null;
      return [...tables.assets.values()].filter((a) => a.user_id === userId && a.deleted_at && (!filter || filter.has(a.id))).map((a) => { a.deleted_at = null; return a.id; });
    },
    async findTrashedAssetIds({ assetIds = null, workflowIds = null, userId = null } = {}) {
      const raw = Array.isArray(assetIds) ? assetIds : Array.isArray(workflowIds) ? workflowIds : null;
      const filter = raw ? new Set(raw.map((id) => String(id || "").trim()).filter(Boolean)) : null;
      return [...tables.assets.values()].filter((a) => a.deleted_at && (!userId || a.user_id === userId) && (!filter || filter.has(a.id))).map((a) => a.id);
    },
    async listPaginated({ userId, projectId = null, folderId = undefined, folderIds = null, sourceType = null, favorited = undefined, mediaId = null, assetIds = null, limit = 20, decodedCursor = null } = {}) {
      if (!userId || (Array.isArray(assetIds) && !assetIds.length) || (Array.isArray(folderIds) && !folderIds.length)) return { items: [], hasMore: false, nextCursor: null };
      const filterIds = Array.isArray(assetIds) ? new Set(assetIds.filter(Boolean))
        : mediaId ? new Set(tables.assetMedia.filter((l) => l.media_id === mediaId).map((l) => l.asset_id)) : null;
      if (filterIds && !filterIds.size) return { items: [], hasMore: false, nextCursor: null };
      const rows = [...tables.assets.values()].filter((a) => {
        if (a.user_id !== userId || a.deleted_at !== null) return false;
        if (projectId && a.project_id !== projectId) return false;
        if (Array.isArray(folderIds) ? !folderIds.includes(a.folder_id) : (folderId === "none" || folderId === null) ? a.folder_id !== null : (typeof folderId === "string" && folderId.trim() && a.folder_id !== folderId.trim())) return false;
        if (sourceType && a.source_type !== sourceType) return false;
        if (typeof favorited === "boolean" && Boolean(a.favorited) !== favorited) return false;
        return !filterIds || filterIds.has(a.id);
      });
      return paginateDesc(rows, "create_time", limit, decodedCursor, (r) => normAsset(clone(r)));
    },
    async listTrashedPaginated({ userId, projectId = null, limit = 20, decodedCursor = null } = {}) {
      if (!userId) return { items: [], hasMore: false, nextCursor: null };
      return paginateDesc([...tables.assets.values()].filter((a) => a.user_id === userId && a.deleted_at !== null && (!projectId || a.project_id === projectId)), "deleted_at", limit, decodedCursor, (r) => normAsset(clone(r)));
    },
  };

  const assetMedia = {
    async linkMedia({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id, role = "output", parentMediaId = null, parent_media_id = null, versionNumber, version_number, is_primary, isPrimary, metadata } = {}) {
      const aId = assetId || asset_id || workflowId || workflow_id;
      const mId = pickId(mediaId, media_id);
      if (!aId || !mId) return null;
      const hasP = is_primary !== undefined || isPrimary !== undefined;
      const wantP = Boolean(is_primary ?? isPrimary ?? false);
      const ex = tables.assetMedia.find((l) => l.asset_id === aId && l.media_id === mId);
      if (ex && !hasP) { if (isObj(metadata)) ex.metadata = clone(metadata); return clone(ex); }
      if (wantP) for (const l of tables.assetMedia) if (l.asset_id === aId && l.media_id !== mId) l.is_primary = false;
      if (ex) { ex.is_primary = wantP; return clone(ex); }
      const row = { id: randomUUID(), asset_id: aId, workflow_id: aId, media_id: mId, version_number: versionNumber ?? version_number ?? nextVer(aId), parent_media_id: pickId(parentMediaId, parent_media_id), role: normAssetRole(role), is_primary: wantP, metadata: isObj(metadata) ? clone(metadata) : {}, created_at: nextIso() };
      tables.assetMedia.push(row);
      return clone(row);
    },
    async attachVersion({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id, role = "output", parentMediaId = null, parent_media_id = null, setPrimary, set_primary, autoPrimary, maxAllowed = null, metadata = {} } = {}) {
      const aId = assetId || asset_id || workflowId || workflow_id;
      const mId = pickId(mediaId, media_id);
      if (!aId || !mId) return null;
      const ex = tables.assetMedia.find((l) => l.asset_id === aId && l.media_id === mId);
      if (ex) return { ...clone(ex), is_existing: true };
      const count = tables.assetMedia.filter((l) => l.asset_id === aId).length;
      if (maxAllowed != null && count >= maxAllowed) throw dbErr("23514", `Maximum ${maxAllowed} media items allowed per asset.`, 400, "asset_media_quota_exceeded");
      const wantP = setPrimary !== undefined ? Boolean(setPrimary) : set_primary !== undefined ? Boolean(set_primary) : autoPrimary != null ? Boolean(autoPrimary) : true;
      if (wantP) for (const l of tables.assetMedia) if (l.asset_id === aId) l.is_primary = false;
      const row = { id: randomUUID(), asset_id: aId, workflow_id: aId, media_id: mId, version_number: nextVer(aId), parent_media_id: pickId(parentMediaId, parent_media_id), role: normAssetRole(role), is_primary: wantP, metadata: isObj(metadata) ? clone(metadata) : {}, created_at: nextIso() };
      tables.assetMedia.push(row);
      return { ...clone(row), is_existing: false };
    },
    async attachMedia(params = {}) { return this.attachVersion({ autoPrimary: true, ...params }); },
    async attachReferenceMedia(params = {}) { return this.attachVersion(params); },
    async setPrimaryMedia({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id }) {
      const aId = assetId || asset_id || workflowId || workflow_id;
      const mId = pickId(mediaId, media_id);
      if (!aId || !mId) return null;
      const target = tables.assetMedia.find((l) => l.asset_id === aId && l.media_id === mId);
      if (!target) return this.linkMedia({ assetId: aId, mediaId: mId, role: "output", is_primary: true });
      for (const l of tables.assetMedia) if (l.asset_id === aId) l.is_primary = l.media_id === mId;
      return clone(target);
    },
    async setPrimaryMediaIfNone({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id }) {
      const aId = assetId || asset_id || workflowId || workflow_id;
      const mId = pickId(mediaId, media_id);
      if (tables.assetMedia.some((l) => l.asset_id === aId && l.is_primary === true)) return false;
      const target = tables.assetMedia.find((l) => l.asset_id === aId && l.media_id === mId);
      return target ? (target.is_primary = true) : false;
    },
    async clearPrimaryMedia({ assetId, asset_id, workflowId, workflow_id }) { const aId = assetId || asset_id || workflowId || workflow_id; for (const l of tables.assetMedia) if (l.asset_id === aId) l.is_primary = false; },
    async getPrimaryMedia(assetId) { const l = tables.assetMedia.find((x) => x.asset_id === assetId && x.is_primary === true); return l ? joinAssetLink(l) : null; },
    async findVersionsByAsset(assetId) { return tables.assetMedia.filter((l) => l.asset_id === assetId).sort((a, b) => a.version_number - b.version_number).map(joinAssetLink); },
    async findByAsset(assetId) { return this.findVersionsByAsset(assetId); },
    async findByAssetIds(ids = []) { const s = new Set(ids.filter(Boolean)); return tables.assetMedia.filter((l) => s.has(l.asset_id)).sort((a, b) => a.version_number - b.version_number).map(joinAssetLink); },
    async findRelationsByAssetIds(ids = []) { const s = new Set(ids.filter(Boolean)); return tables.assetMedia.filter((l) => s.has(l.asset_id)).sort((a, b) => a.version_number - b.version_number).map(clone); },
    async findLatestByAsset(assetId) {
      const hit = tables.assetMedia.filter((l) => l.asset_id === assetId).sort((a, b) => b.version_number - a.version_number).find((l) => tables.media.get(l.media_id)?.url);
      return hit ? { ...joinAssetLink(hit), asset: tables.assets.get(assetId) ? normAsset(clone(tables.assets.get(assetId))) : null } : null;
    },
    async findMediaByIdOrAsset(id) { const d = tables.media.get(id); return d?.url != null ? normMedia(clone(d)) : this.findLatestByAsset(id); },
    async findWithContext(mediaId) {
      const m = tables.media.get(mediaId);
      if (!m) return null;
      const l = tables.assetMedia.find((x) => x.media_id === mediaId) || null;
      return { ...normMedia(clone(m)), asset_id: l?.asset_id ?? null, workflow_id: l?.asset_id ?? null, version_number: l?.version_number ?? null, parent_media_id: l?.parent_media_id ?? null, role: l?.role ?? null, asset: l && tables.assets.get(l.asset_id) ? normAsset(clone(tables.assets.get(l.asset_id))) : null };
    },
    async findMediaStatusesByAssetIds(ids = []) {
      const grouped = new Map(ids.filter(Boolean).map((id) => [id, []]));
      for (const l of tables.assetMedia) { const m = tables.media.get(l.media_id); if (grouped.has(l.asset_id) && m) grouped.get(l.asset_id).push({ id: m.id, status: m.status ?? null, url: m.url ?? null }); }
      return grouped;
    },
    async findByMedia(mediaId) { return tables.assetMedia.filter((l) => l.media_id === mediaId).map(clone); },
    async isMediaLinkedToAsset({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id }) { return tables.assetMedia.some((l) => l.asset_id === (assetId || asset_id || workflowId || workflow_id) && l.media_id === pickId(mediaId, media_id)); },
    async unlink({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id, role = null } = {}) {
      const aId = assetId || asset_id || workflowId || workflow_id, mId = pickId(mediaId, media_id), r = role ? normAssetRole(role, null) : null;
      unlinkFrom("assetMedia", (l) => (!aId || l.asset_id === aId) && (!mId || l.media_id === mId) && (!r || l.role === r));
    },
    async unlinkByAsset(assetId) { return this.unlink({ assetId }); },
    async unlinkByMedia(mediaId) { return this.unlink({ mediaId }); },
    async countLinksForMedia(mediaId, { assetOnly = false, workflowOnly = false } = {}) { return assetOnly || workflowOnly ? tables.assetMedia.filter((l) => l.media_id === mediaId).length : countLinks(mediaId); },
    async unlinkAndReapOrphan({ assetId, asset_id, workflowId, workflow_id, mediaId, media_id, role = null } = {}) {
      const aId = assetId || asset_id || workflowId || workflow_id, mId = pickId(mediaId, media_id), r = role ? normAssetRole(role, null) : null;
      if (!aId || !mId) return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: 0, reason: "missing_ids" };
      const { removed, flagged } = unlinkFrom("assetMedia", (l) => l.asset_id === aId && l.media_id === mId && (!r || l.role === r), "is_primary");
      if (!removed) return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: countLinks(mId), reason: "relation_not_found" };
      const reap = reapIfOrphan(mId);
      return { unlinked: true, is_orphan: reap.isOrphan, storage_url: reap.storageUrl, remaining_links: reap.remainingLinks, was_primary: flagged };
    },
    async failPendingMediaByAsset(assetId, errorMessage = null) { return media.failPendingMediaByIds(tables.assetMedia.filter((l) => l.asset_id === assetId).map((l) => l.media_id), errorMessage || "Generation failed"); },
    async deleteByIdAndAsset(mediaId, assetId = null) {
      if (!mediaId) return { deleted: false, unlinked: false, remainingLinks: 0, storageUrl: null };
      if (!assetId) { const r = reapIfOrphan(mediaId); return { deleted: r.isOrphan, unlinked: false, remainingLinks: r.remainingLinks, storageUrl: r.storageUrl }; }
      const r = await this.unlinkAndReapOrphan({ assetId, mediaId });
      return { deleted: r.is_orphan, unlinked: r.unlinked, remainingLinks: r.remaining_links, storageUrl: r.storage_url };
    },
  };

  const characters = {
    async upsert(p = {}) {
      const id = p.id || randomUUID(), prev = tables.characters.get(id), now = nextIso();
      const row = {
        id, user_id: p.user_id ?? prev?.user_id ?? null, project_id: p.project_id ?? prev?.project_id ?? null,
        name: p.name ?? p.title ?? prev?.name ?? "Untitled Character", description: p.description ?? p.character_info ?? prev?.description ?? null,
        is_favorited: p.is_favorited !== undefined ? Boolean(p.is_favorited) : p.favorited !== undefined ? Boolean(p.favorited) : Boolean(prev?.is_favorited),
        profile: packProfile(p, prev?.profile), created_at: p.created_at ?? prev?.created_at ?? now, updated_at: now,
      };
      tables.characters.set(id, row);
      return normChar(clone(row));
    },
    async findById(id) { return normChar(clone(tables.characters.get(id) || null)); },
    async findByCharacterId(id) { return this.findById(id); },
    async findByProject(projectId) { return [...tables.characters.values()].filter((c) => c.project_id === projectId).sort((a, b) => cmpDesc(a, b, "created_at")).map((c) => normChar(clone(c))); },
    async updateCharacterFields(id, f = {}) {
      const c = tables.characters.get(id);
      if (!c) return null;
      if (f.name !== undefined || f.title !== undefined) c.name = f.name ?? f.title;
      if (f.description !== undefined || f.character_info !== undefined) c.description = f.description ?? f.character_info;
      if (f.is_favorited !== undefined || f.favorited !== undefined) c.is_favorited = Boolean(f.is_favorited ?? f.favorited);
      if (f.project_id !== undefined) c.project_id = f.project_id;
      c.profile = packProfile(f, c.profile); c.updated_at = nextIso();
      return normChar(clone(c));
    },
    async updateFields(id, f) { return this.updateCharacterFields(id, f); },
    async deleteById(id) {
      tables.characters.delete(id);
      tables.characterMedia = tables.characterMedia.filter((l) => l.character_id !== id);
    },
    async delete(id) { return this.deleteById(id); },
    async listPaginated({ userId, projectId = null, favorited = undefined, limit = 20, decodedCursor = null, cursor = null } = {}) {
      if (!userId) return { items: [], hasMore: false, nextCursor: null };
      const rows = [...tables.characters.values()].filter((c) => c.user_id === userId && (!projectId || c.project_id === projectId) && (favorited == null || Boolean(c.is_favorited) === Boolean(favorited)));
      return paginateDesc(rows, "created_at", limit, resolveTsCursor(decodedCursor, cursor), (c) => normChar(clone(c)));
    },
  };

  const characterMedia = {
    async findByCharacter(cId) { return tables.characterMedia.filter((l) => l.character_id === cId).map((l) => joinMedia(l, { character_id: l.character_id, characterId: l.character_id, role: l.role, mediaRole: l.role })); },
    async findByCharacterIds(ids = []) { const s = new Set(ids.filter(Boolean)); return tables.characterMedia.filter((l) => s.has(l.character_id) && tables.media.has(l.media_id)).map((l) => joinMedia(l, { character_id: l.character_id, characterId: l.character_id, role: l.role, mediaRole: l.role })); },
    async findByMedia(mId) { return tables.characterMedia.filter((l) => l.media_id === mId).map((l) => ({ id: l.id, character_id: l.character_id, media_id: l.media_id, role: l.role, created_at: l.created_at })); },
    async getLatestSheetMedia(cId) {
      const sheets = tables.characterMedia.filter((l) => l.character_id === cId && l.role === "sheet").map((l) => joinMedia(l, { character_id: l.character_id, characterId: l.character_id, role: l.role, mediaRole: l.role })).sort((a, b) => cmpDesc({ ...a, id: a.link_id }, { ...b, id: b.link_id }, "created_at"));
      return sheets.find((r) => String(r.status || "").toLowerCase() !== "failed") || sheets[0] || null;
    },
    async attachMedia({ characterId, character_id, mediaId, media_id, role = "detail", maxAllowed } = {}) {
      const cId = pickId(characterId, character_id), mId = pickId(mediaId, media_id), r = String(role || "detail").trim().toLowerCase();
      if (!cId || !mId) return null;
      if (!CHAR_ROLES.has(r)) throw dbErr("22023", `Invalid character_media role: ${r}`, 400);
      const cap = maxAllowed !== undefined ? maxAllowed : (r === "detail" ? 5 : null);
      const ex = tables.characterMedia.find((l) => l.character_id === cId && l.media_id === mId);
      if (ex) {
        if (r === "sheet") { ex.role = "sheet"; ex.created_at = nextIso(); }
        return { character_id: cId, media_id: mId, role: ex.role, current_count: tables.characterMedia.filter((l) => l.character_id === cId && l.role === ex.role).length, max_allowed: cap, is_existing: true };
      }
      const cnt = tables.characterMedia.filter((l) => l.character_id === cId && l.role === r).length;
      if (cap != null && cnt >= cap) throw dbErr("23514", `Maximum ${cap} reference images allowed per character. Current: ${cnt}`, 400, "character_media_quota_exceeded");
      tables.characterMedia.push({ id: randomUUID(), character_id: cId, media_id: mId, role: r, metadata: {}, created_at: nextIso() });
      return { character_id: cId, media_id: mId, role: r, current_count: cnt + 1, max_allowed: cap, is_existing: false };
    },
    async unlinkAndReapOrphan(cArg, mArg, rArg = null) {
      const cId = isObj(cArg) ? pickId(cArg.characterId, cArg.character_id) : cArg;
      const mId = isObj(cArg) ? pickId(cArg.mediaId, cArg.media_id) : mArg;
      const r = (isObj(cArg) ? cArg.role : rArg) ? String(isObj(cArg) ? cArg.role : rArg).trim().toLowerCase() : null;
      if (!cId || !mId) return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: 0, reason: "missing_ids" };
      const { removed } = unlinkFrom("characterMedia", (l) => l.character_id === cId && l.media_id === mId && (!r || l.role === r));
      if (!removed) return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: countLinks(mId), reason: "relation_not_found" };
      const reap = reapIfOrphan(mId);
      return { unlinked: true, is_orphan: reap.isOrphan, storage_url: reap.storageUrl, remaining_links: reap.remainingLinks };
    },
    async countLinksForMedia(mId) { return tables.characterMedia.filter((l) => l.media_id === mId).length; },
  };

  const elements = {
    async findById(id) { return clone(tables.elements.get(id) || null); },
    async resolveRecord(id) { return id && UUID_RE.test(String(id)) ? this.findById(id) : null; },
    async findByProject(projectId) { return [...tables.elements.values()].filter((e) => e.project_id === projectId).sort((a, b) => cmpDesc(a, b, "create_time")).map(clone); },
    async list({ projectId } = {}) { return this.findByProject(projectId); },
    async findByName(name, projectId) { return clone([...tables.elements.values()].find((e) => e.project_id === projectId && String(e.name || "").toLowerCase() === String(name || "").toLowerCase()) || null); },
    async create(p = {}) {
      const row = {
        id: p.id || randomUUID(), user_id: p.user_id ?? null, project_id: p.project_id ?? null,
        name: String(p.name || "").replace(/^@+/, "").trim(), description: p.description == null ? null : String(p.description).trim() || null,
        guidelines: Array.isArray(p.guidelines) ? p.guidelines.map((g) => String(g).trim()).filter(Boolean).join("\n") : String(p.guidelines || "").trim(),
        element_type: p.element_type || "object", is_favorited: Boolean(p.is_favorited), create_time: p.create_time || p.created_at || nextIso(),
      };
      tables.elements.set(row.id, row);
      return clone(row);
    },
    async update(id, u = {}) {
      const e = tables.elements.get(id);
      if (!e) return null;
      if (u.name !== undefined) e.name = String(u.name || "").replace(/^@+/, "").trim();
      if (u.description !== undefined) e.description = u.description == null ? null : String(u.description).trim() || null;
      if (u.guidelines !== undefined) e.guidelines = Array.isArray(u.guidelines) ? u.guidelines.join("\n") : String(u.guidelines ?? "").trim();
      if (u.element_type !== undefined) e.element_type = u.element_type;
      if (u.is_favorited !== undefined) e.is_favorited = Boolean(u.is_favorited);
      if (u.project_id !== undefined) e.project_id = u.project_id;
      return clone(e);
    },
    async deleteById(id) {
      const e = tables.elements.get(id);
      if (!e) return null;
      tables.elements.delete(id);
      tables.elementMedia = tables.elementMedia.filter((l) => l.element_id !== id);
      return clone(e);
    },
    async listPaginated({ userId, projectId = null, elementType = null, favorited = undefined, limit = 20, decodedCursor = null, cursor = null } = {}) {
      if (!userId) return { items: [], hasMore: false, nextCursor: null };
      const rows = [...tables.elements.values()].filter((e) => e.user_id === userId && (!projectId || e.project_id === projectId) && (!elementType || e.element_type === String(elementType).trim().toLowerCase()) && (favorited == null || Boolean(e.is_favorited) === Boolean(favorited)));
      return paginateDesc(rows, "create_time", limit, resolveTsCursor(decodedCursor, cursor));
    },
  };

  const elementMedia = {
    async findByElement(eId) { return tables.elementMedia.filter((l) => l.element_id === eId).map((l) => joinMedia(l, { element_id: l.element_id, elementId: l.element_id, is_cover: Boolean(l.is_cover), isCover: Boolean(l.is_cover) })); },
    async findByElementIds(ids = []) { const s = new Set(ids.filter(Boolean)); return tables.elementMedia.filter((l) => s.has(l.element_id) && tables.media.has(l.media_id)).map((l) => joinMedia(l, { element_id: l.element_id, elementId: l.element_id, is_cover: Boolean(l.is_cover), isCover: Boolean(l.is_cover) })); },
    async findByMedia(mId) { return tables.elementMedia.filter((l) => l.media_id === mId).map((l) => ({ id: l.id, element_id: l.element_id, media_id: l.media_id, is_cover: Boolean(l.is_cover), created_at: l.created_at })); },
    async getCoverMedia(eId) { const h = tables.elementMedia.find((l) => l.element_id === eId && l.is_cover === true); return h ? joinMedia(h, { element_id: h.element_id, elementId: h.element_id, is_cover: true, isCover: true }) : null; },
    async attachMedia({ elementId, element_id, mediaId, media_id, maxAllowed = 6, autoCover = true } = {}) {
      const eId = pickId(elementId, element_id), mId = pickId(mediaId, media_id), cap = maxAllowed ?? 6;
      if (!eId || !mId) return null;
      const cnt = tables.elementMedia.filter((l) => l.element_id === eId).length;
      const ex = tables.elementMedia.find((l) => l.element_id === eId && l.media_id === mId);
      if (ex) return { element_id: eId, media_id: mId, is_cover: Boolean(ex.is_cover), current_count: cnt, max_allowed: cap, is_existing: true };
      if (cnt >= cap) throw dbErr("23514", `Maximum ${cap} reference images allowed per element. Current: ${cnt}`, 400, "element_media_quota_exceeded");
      const isCover = autoCover === false ? false : !tables.elementMedia.some((l) => l.element_id === eId && l.is_cover === true);
      tables.elementMedia.push({ id: randomUUID(), element_id: eId, media_id: mId, is_cover: isCover, metadata: {}, created_at: nextIso() });
      return { element_id: eId, media_id: mId, is_cover: isCover, current_count: cnt + 1, max_allowed: cap, is_existing: false };
    },
    async setCoverMedia(eArg, mArg) {
      const eId = isObj(eArg) ? pickId(eArg.elementId, eArg.element_id) : eArg, mId = isObj(eArg) ? pickId(eArg.mediaId, eArg.media_id) : mArg;
      if (!tables.elementMedia.find((l) => l.element_id === eId && l.media_id === mId)) throw dbErr("P0002", `Media ${mId} is not associated with element ${eId}`, 404);
      for (const l of tables.elementMedia) if (l.element_id === eId) l.is_cover = l.media_id === mId;
      return { element_id: eId, media_id: mId, is_cover: true };
    },
    async setCoverMediaIfNone(eArg, mArg) {
      const eId = isObj(eArg) ? pickId(eArg.elementId, eArg.element_id) : eArg, mId = isObj(eArg) ? pickId(eArg.mediaId, eArg.media_id) : mArg;
      const target = tables.elementMedia.find((l) => l.element_id === eId && l.media_id === mId);
      if (!target) throw dbErr("P0002", `Media ${mId} is not associated with element ${eId}`, 404);
      return tables.elementMedia.some((l) => l.element_id === eId && l.is_cover === true) ? false : (target.is_cover = true);
    },
    async clearCoverMedia(eArg) { const eId = isObj(eArg) ? pickId(eArg.elementId, eArg.element_id) : eArg; for (const l of tables.elementMedia) if (l.element_id === eId) l.is_cover = false; },
    async unlinkAndReapOrphan(eArg, mArg) {
      const eId = isObj(eArg) ? pickId(eArg.elementId, eArg.element_id) : eArg, mId = isObj(eArg) ? pickId(eArg.mediaId, eArg.media_id) : mArg;
      if (!eId || !mId) return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: 0, was_cover: false, reason: "missing_ids" };
      const { removed, flagged } = unlinkFrom("elementMedia", (l) => l.element_id === eId && l.media_id === mId, "is_cover");
      if (!removed) return { unlinked: false, is_orphan: false, storage_url: null, remaining_links: countLinks(mId), was_cover: false, reason: "relation_not_found" };
      // Zero auto-promote: remaining images keep is_cover = false.
      const reap = reapIfOrphan(mId);
      return { unlinked: true, is_orphan: reap.isOrphan, storage_url: reap.storageUrl, remaining_links: reap.remainingLinks, was_cover: flagged };
    },
    async countLinksForMedia(mId) { return tables.elementMedia.filter((l) => l.media_id === mId).length; },
  };

  for (const k of ["projects", "folders", "media", "assets", "characters", "elements"]) for (const r of seed[k] || []) tables[k].set(r.id, clone(r));
  for (const k of ["assetMedia", "characterMedia", "elementMedia"]) for (const r of seed[k] || []) tables[k].push(clone(r));
  for (const [k, v] of Object.entries(seed.storage || {})) storageService.objects.set(k, { key: k, buffer: Buffer.from(v), size: Buffer.byteLength(v), contentType: "application/octet-stream", uploadedAt: nextIso() });

  function reset() {
    for (const k of ["projects", "folders", "media", "assets", "characters", "elements"]) tables[k].clear();
    tables.assetMedia.length = 0; tables.characterMedia.length = 0; tables.elementMedia.length = 0;
    storageService.objects.clear(); auth.reset(); clockMs = Date.UTC(2026, 0, 1);
  }

  return { db: { projects, folders, media, assets, assetMedia, characters, characterMedia, elements, elementMedia }, tables, storageService, auth, executeVisionLLM, reset };
}

export default createInMemoryWorkspaceFake;
