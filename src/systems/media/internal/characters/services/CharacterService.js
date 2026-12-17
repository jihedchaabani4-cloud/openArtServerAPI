/**
 * @owns System 6: Characters
 * CharacterService
 * Canonical owner of all standalone Character entity operations, lifecycle, and domain orchestration.
 *
 * Clean Architecture Boundary:
 *   - CharacterMediaService handles storage uploads, Supabase buckets, and `character_media` rows.
 *   - CharacterGenerationService handles AI WorkflowDispatchService job dispatching and LLM descriptions.
 *   - CharacterRepository (db.characters) & CharacterMediaRepository (db.characterMedia) handle persistence.
 *   - Zero reads/writes to `public.workflow` or `public.workflow_media`.
 */

import { randomUUID } from "node:crypto";
import {
    crudOperationLog,
    CrudServiceError,
    ValidationError as SharedValidationError,
    createLogger,
    parsePaginationParams,
} from "#shared";
import { CharacterGenerationService } from "./CharacterGenerationService.js";
import { characterMediaRepository } from "../db/CharacterMediaRepository.js";
import { hasInFlightMedia } from "../../media/tools.js";
import { MediaConflictError } from "../../errors.js";
import { toV1CharacterDto, toV1CharacterMediaItem } from "./characterMediaDto.js";
import { CharactersError } from "../errors.js";
import {
    assertOwns as defaultAssertOwns,
    assertOwnsAny as defaultAssertOwnsAny,
    toMediaIdList,
} from "#identity/tools";

export { toV1CharacterDto, toV1CharacterMediaItem };

const logger = createLogger("character-service");
const ALLOWED_PROFILE_KEYS = ["archetype", "gender", "style", "traits", "keywords", "guidelines"];

function pickCleanProfile(rawProfile) {
    if (!rawProfile || typeof rawProfile !== "object" || Array.isArray(rawProfile)) {
        return {};
    }
    const clean = {};
    for (const key of ALLOWED_PROFILE_KEYS) {
        if (rawProfile[key] !== undefined) {
            clean[key] = rawProfile[key];
        }
    }
    return clean;
}

export class CharacterService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db                   - Repository map (db.characters, db.characterMedia, db.media, db.projects)
     * @param {Object} [deps.workflowDispatcher] - WorkflowDispatchService instance
     * @param {Object} deps.mediaService         - Pre-configured CharacterMediaService (required)
     * @param {Object} [deps.generationService]  - Optional pre-configured CharacterGenerationService
     * @param {Object} [deps.storageService]     - Optional StorageService (falls back to mediaService.storageService)
     * @param {Function} [deps.assertOwns]       - Ownership assertion function
     * @param {Function} [deps.assertOwnsAny]    - Multi-type ownership assertion function
     * @param {Function} [deps.resolveProjectId] - IoC callback resolving default/explicit project_id (zero #workspace/tools import per R14)
     */
    constructor({
        db,
        workflowDispatcher,
        mediaService,
        generationService,
        storageService = null,
        assertOwns = defaultAssertOwns,
        assertOwnsAny = defaultAssertOwnsAny,
        resolveProjectId = null,
    } = {}) {
        this.db = db;

        if (!mediaService) {
            throw new CharactersError(
                "CHARACTERS_CONFIGURATION_ERROR",
                "CharacterService requires mediaService (CharacterMediaService)",
                {
                    type: "PROGRAMMER",
                    category: "SERVER_FAULT",
                    statusCode: 500,
                }
            );
        }
        this.mediaService = mediaService;
        this.storageService = storageService || mediaService.storageService || null;
        this.assertOwns = assertOwns || defaultAssertOwns;
        this.assertOwnsAny = assertOwnsAny || defaultAssertOwnsAny;
        this.resolveProjectId = typeof resolveProjectId === "function" ? resolveProjectId : null;
        this.generationService = generationService || new CharacterGenerationService({
            db,
            workflowDispatcher: workflowDispatcher || null,
        });
    }

    /**
     * IoC setter for default project resolution callback wired at container composition root.
     *
     * @param {Function|null} fn
     */
    setResolveProjectId(fn) {
        this.resolveProjectId = typeof fn === "function" ? fn : null;
    }

    _getCharMediaRepo() {
        return this.db?.characterMedia || characterMediaRepository;
    }

    async _resolveProjectIdForWrite({ projectId, userId, operation }) {
        const trimmed = typeof projectId === "string" ? projectId.trim() : "";
        if (!trimmed || trimmed === "default") {
            if (!this.resolveProjectId) {
                throw new CrudServiceError("project_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    operation,
                });
            }
            const resolved = await this.resolveProjectId({
                userId,
                projectId: trimmed || undefined,
            });
            const resolvedId = typeof resolved === "string" ? resolved : resolved?.id;
            if (!resolvedId) {
                throw new CharactersError(
                    "CHARACTERS_PROJECT_RESOLUTION_FAILED",
                    "Failed to resolve default project",
                    { statusCode: 500, category: "SERVER_FAULT" }
                );
            }
            return resolvedId;
        }

        await this.assertOwns("project", trimmed, userId);
        return trimmed;
    }

    async _resolveProjectIdForList({ projectId, userId }) {
        const trimmed = typeof projectId === "string" ? projectId.trim() : "";
        if (!trimmed) return null;

        if (trimmed === "default") {
            if (!this.resolveProjectId) {
                throw new CharactersError(
                    "CHARACTERS_CONFIGURATION_ERROR",
                    "resolveProjectId is not configured on CharacterService",
                    { type: "PROGRAMMER", category: "SERVER_FAULT", statusCode: 500 }
                );
            }
            const resolved = await this.resolveProjectId({ userId, projectId: "default" });
            const resolvedId = typeof resolved === "string" ? resolved : resolved?.id;
            if (!resolvedId) {
                throw new CharactersError(
                    "CHARACTERS_PROJECT_RESOLUTION_FAILED",
                    "Failed to resolve default project",
                    { statusCode: 500, category: "SERVER_FAULT" }
                );
            }
            return resolvedId;
        }

        await this.assertOwns("project", trimmed, userId);
        return trimmed;
    }

    async _resolveMissingMediaById(rows = []) {
        const missingIds = new Set();
        for (const row of rows) {
            if (!row || typeof row !== "object") continue;
            const embedded = Array.isArray(row.media) ? row.media[0] : row.media;
            if (
                row.url !== undefined ||
                row.status !== undefined ||
                embedded?.url !== undefined ||
                embedded?.status !== undefined
            ) {
                continue;
            }
            const mId = row.media_id || row.mediaId || row.id;
            if (mId) missingIds.add(mId);
        }

        const mediaById = new Map();
        if (missingIds.size === 0 || !this.db?.media) return mediaById;

        const idList = [...missingIds];
        if (typeof this.db.media.findByIds === "function") {
            const fetched = (await this.db.media.findByIds(idList).catch(() => [])) || [];
            for (const rec of Array.isArray(fetched) ? fetched : []) {
                if (rec?.id) mediaById.set(rec.id, rec);
            }
            return mediaById;
        }

        if (typeof this.db.media.findById === "function") {
            for (const id of idList) {
                const rec = await this.db.media.findById(id).catch(() => null);
                if (rec?.id) mediaById.set(rec.id, rec);
                else if (rec) mediaById.set(id, { id, ...rec });
            }
        }
        return mediaById;
    }

    async _hydrateCharacterLinks(characterId) {
        const charMediaRepo = this._getCharMediaRepo();
        const rawRows =
            typeof charMediaRepo?.findByCharacter === "function"
                ? (await charMediaRepo.findByCharacter(characterId)) || []
                : [];
        const rows = Array.isArray(rawRows) ? rawRows.filter(Boolean) : [];
        if (rows.length === 0) return [];

        const mediaById = await this._resolveMissingMediaById(rows);
        return rows.map((row) => {
            const mId = row.media_id || row.mediaId || row.id;
            const mRec = mId ? mediaById.get(mId) : null;
            return mRec ? { ...mRec, ...row, media_id: mId, id: mId } : row;
        });
    }

    async _hydrateBatchCharacterLinks(chars = []) {
        const mediaByCharId = new Map();
        if (!Array.isArray(chars) || chars.length === 0) return mediaByCharId;

        const charMediaRepo = this._getCharMediaRepo();
        const characterIds = chars.map((c) => c.id).filter(Boolean);
        let allRows = [];

        if (characterIds.length > 0 && typeof charMediaRepo?.findByCharacterIds === "function") {
            const fetched = (await charMediaRepo.findByCharacterIds(characterIds)) || [];
            allRows = Array.isArray(fetched) ? fetched.filter(Boolean) : [];
        } else if (typeof charMediaRepo?.findByCharacter === "function") {
            for (const char of chars) {
                if (!char.id) continue;
                const fetched = (await charMediaRepo.findByCharacter(char.id)) || [];
                for (const row of Array.isArray(fetched) ? fetched : []) {
                    if (!row) continue;
                    allRows.push(
                        row.character_id || row.characterId ? row : { ...row, character_id: char.id }
                    );
                }
            }
        }

        const mediaById = await this._resolveMissingMediaById(allRows);
        for (const row of allRows) {
            const cId = row.character_id || row.characterId;
            if (!cId) continue;
            const mId = row.media_id || row.mediaId || row.id;
            const mRec = mId ? mediaById.get(mId) : null;
            const hydratedRow = mRec ? { ...mRec, ...row, media_id: mId, id: mId } : row;
            if (!mediaByCharId.has(cId)) mediaByCharId.set(cId, []);
            mediaByCharId.get(cId).push(hydratedRow);
        }

        return mediaByCharId;
    }

    async _assertNoInFlightCharacterMedia(characterId, links = []) {
        const list = Array.isArray(links) ? links.filter(Boolean) : [];
        if (list.length === 0) return;

        const mediaToCheck = [...list];
        const idsMissingStatus = list
            .filter((l) => l.status === undefined && (l.media_id || l.mediaId || l.id))
            .map((l) => l.media_id || l.mediaId || l.id);

        if (idsMissingStatus.length > 0 && this.db?.media) {
            if (typeof this.db.media.findByIds === "function") {
                const fetched = (await this.db.media.findByIds(idsMissingStatus).catch(() => [])) || [];
                if (Array.isArray(fetched)) mediaToCheck.push(...fetched);
            } else if (typeof this.db.media.findById === "function") {
                for (const mId of idsMissingStatus) {
                    const rec = await this.db.media.findById(mId).catch(() => null);
                    if (rec) mediaToCheck.push(rec);
                }
            }
        }

        if (hasInFlightMedia(mediaToCheck)) {
            throw new MediaConflictError(
                "Cannot delete character while linked media is still processing",
                {
                    code: "media_processing",
                    errorCode: "MEDIA_PROCESSING",
                    statusCode: 409,
                    context: { characterId },
                }
            );
        }
    }

    // ── createCharacter ──────────────────────────────────────────────────────

    /**
     * Creates a standalone Character entity in `public.characters` (no workflow container).
     * If an uploaded file, imageUrl, or existing mediaId is provided, stores/attaches the sheet media
     * directly without AI generation. Otherwise, enqueues the AI turnaround sheet generation job via Redis.
     */
    async createCharacter({
        projectId,
        userId,
        name,
        prompt = "",
        description = "",
        traits = {},
        file = null,
        mediaId = null,
        imageUrl = null,
        references = [],
    }) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "createCharacter", projectId });

        try {
            if (!projectId) {
                throw new CrudServiceError("project_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "createCharacter",
                });
            }

            if (!userId) {
                throw new CrudServiceError("userId is required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "createCharacter",
                });
            }

            await this.assertOwns("project", projectId, userId);

            // Enforce ownership across all references before creating any DB records
            const sanitizedReferences = toMediaIdList(references);
            for (const refId of sanitizedReferences) {
                if (!refId.startsWith("http")) {
                    await this.assertOwnsAny(["character", "media", "element", "workflow"], refId.trim(), userId);
                }
            }

            const cleanMediaId = typeof mediaId === "string" && mediaId.trim() ? mediaId.trim() : null;
            if (cleanMediaId && !file && !imageUrl) {
                await this.assertOwns("media", cleanMediaId, userId);
            }

            const characterId = randomUUID();
            const charName = name?.trim() || prompt?.slice(0, 40) || "Untitled Character";
            const charPrompt = (prompt || description)?.trim() || charName;
            const normalizedTraits =
                traits && typeof traits === "object" && !Array.isArray(traits) && Object.keys(traits).length > 0
                    ? traits
                    : null;

            // 1. Persist standalone character row (slim Stage 1 schema)
            const upsertPayload = {
                id: characterId,
                project_id: projectId,
                user_id: userId,
                name: charName,
                description: charPrompt,
                profile: normalizedTraits ? { traits: normalizedTraits } : {},
                updated_at: new Date().toISOString(),
            };

            const char = await this.db.characters.upsert(upsertPayload);

            // 2. Case A: User provided sheet media directly (file, imageUrl, or existing mediaId)
            if (file || imageUrl || cleanMediaId) {
                const isExistingMedia = Boolean(cleanMediaId && !file && !imageUrl);
                const sheetRes = await this.mediaService.uploadSheetMedia({
                    characterId,
                    file,
                    mediaId: cleanMediaId,
                    imageUrl,
                    projectId,
                    userId,
                });

                crudOperationLog({
                    traceId,
                    operation: "createCharacter",
                    status: "ok",
                    durationMs: Date.now() - start,
                    characterId,
                    mode: isExistingMedia ? "existing-media" : "upload",
                });

                return {
                    characterId,
                    status: "completed",
                    message: isExistingMedia
                        ? "Character created with existing sheet media."
                        : "Character created with uploaded image.",
                    project_id: projectId,
                    character: {
                        ...(char || upsertPayload),
                        sheet_media_id: sheetRes.media?.id || null,
                        status: "completed",
                    },
                    media: sheetRes.media,
                };
            }

            // 3. Case B: AI Visual Sheet Generation
            const genResult = await this.generationService.enqueueSheetGeneration({
                characterId,
                prompt: charPrompt,
                references: sanitizedReferences,
                projectId,
                userId,
                name: charName,
            });

            crudOperationLog({
                traceId,
                operation: "createCharacter",
                status: "ok",
                durationMs: Date.now() - start,
                characterId,
                mode: "ai-generation",
            });

            return {
                characterId,
                taskId: genResult.taskId,
                status: genResult.status,
                needsCredits: genResult.needsCredits,
                message: genResult.message,
                project_id: projectId,
                character: {
                    ...(char || upsertPayload),
                    sheet_media_id: genResult.placeholderMedia?.id || null,
                },
                media: genResult.placeholderMedia,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "createCharacter",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    // ── updateCharacter ──────────────────────────────────────────────────────

    /**
     * Updates standalone character attributes (name, title, description, traits, is_favorited, etc.).
     */
    async updateCharacter({ characterId, updates = {}, userId }) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "updateCharacter", characterId });

        try {
            if (!characterId) {
                throw new CrudServiceError("characterId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "updateCharacter",
                });
            }

            if (userId) {
                await this.assertOwns("character", characterId, userId);
            }

            const charUpdates = { updated_at: new Date().toISOString() };

            const nameVal = updates.name || updates.title || updates.display_name;
            if (nameVal !== undefined) {
                const cleanName = String(nameVal || "").replace(/^@+/, "").trim();
                if (cleanName.length > 0) {
                    charUpdates.name = cleanName;
                } else {
                    const existingChar = await this.db.characters.findByCharacterId(characterId).catch(() => null);
                    charUpdates.name = existingChar?.name || existingChar?.title || "Untitled Character";
                }
            }

            const descVal = updates.description !== undefined ? updates.description : updates.character_info;
            if (descVal !== undefined) {
                charUpdates.description = descVal === null ? null : String(descVal).trim();
            }

            const profileKeys = ["archetype", "gender", "style", "traits", "keywords", "guidelines"];
            const hasProfileUpdate =
                updates.profile !== undefined ||
                updates.more_details !== undefined ||
                profileKeys.some((key) => updates[key] !== undefined);
            if (hasProfileUpdate) {
                const existingChar = await this.db.characters.findByCharacterId(characterId).catch(() => null);
                const nextProfile = {
                    ...(existingChar?.profile && typeof existingChar.profile === "object" ? existingChar.profile : {}),
                    ...(updates.profile && typeof updates.profile === "object" ? updates.profile : {}),
                };
                for (const key of profileKeys) {
                    if (updates[key] !== undefined) nextProfile[key] = updates[key];
                }
                if (updates.more_details !== undefined) {
                    nextProfile.traits = {
                        ...(nextProfile.traits && typeof nextProfile.traits === "object" ? nextProfile.traits : {}),
                        more_details: updates.more_details,
                    };
                }
                charUpdates.profile = nextProfile;
            }
            if (updates.is_favorited !== undefined) charUpdates.is_favorited = Boolean(updates.is_favorited);
            if (updates.favorited !== undefined) charUpdates.is_favorited = Boolean(updates.favorited);

            const updatedChar = await this.db.characters.updateCharacterFields(characterId, charUpdates).catch((err) => {
                logger.warn({ err: err.message }, "[CharacterService] updateCharacter notice");
                return null;
            });

            if (!updatedChar) {
                throw new CrudServiceError("Character not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "updateCharacter",
                });
            }

            crudOperationLog({
                traceId,
                operation: "updateCharacter",
                status: "ok",
                durationMs: Date.now() - start,
                characterId,
            });

            return {
                character: updatedChar,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "updateCharacter",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    // ── deleteCharacter ──────────────────────────────────────────────────────

    /**
     * Directly deletes a standalone character and unlinks all `character_media` rows
     * via the 3-table cross-junction safe `unlink_character_media_and_reap_orphan` RPC,
     * cleaning cloud storage ONLY when `reapResult.is_orphan === true && reapResult.storage_url`.
     */
    async deleteCharacter({ characterId, userId }) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "deleteCharacter", characterId });

        try {
            if (!characterId) {
                throw new CrudServiceError("characterId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "deleteCharacter",
                });
            }

            if (userId) {
                await this.assertOwns("character", characterId, userId);
            }

            const charRecord = await this.db.characters.findByCharacterId(characterId);
            if (!charRecord) {
                throw new CrudServiceError("Character not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "deleteCharacter",
                });
            }

            const resolvedCharId = charRecord.id;
            const charMediaRepo = this._getCharMediaRepo();
            const links = typeof charMediaRepo?.findByCharacter === "function"
                ? (await charMediaRepo.findByCharacter(resolvedCharId)) || []
                : [];

            // Guard against hard-deleting a character while any linked media is in-flight (409 media_processing)
            await this._assertNoInFlightCharacterMedia(resolvedCharId, links);

            const uniqueMediaIds = [...new Set(links.map((l) => l.media_id || l.id).filter(Boolean))];
            let unlinkedMediaCount = 0;
            let deletedOrphanCount = 0;
            const storageFailures = [];

            for (const mediaId of uniqueMediaIds) {
                const reapResult = await charMediaRepo.unlinkAndReapOrphan(resolvedCharId, mediaId, null);
                if (reapResult?.unlinked === true) {
                    unlinkedMediaCount += 1;
                }
                if (reapResult?.unlinked === true && reapResult.is_orphan === true) {
                    deletedOrphanCount += 1;
                    if (reapResult.storage_url && this.storageService?.deleteByUrl) {
                        try {
                            await this.storageService.deleteByUrl(reapResult.storage_url);
                        } catch (storageErr) {
                            storageFailures.push({
                                mediaId,
                                url: reapResult.storage_url,
                                message: storageErr?.message || String(storageErr),
                            });
                            crudOperationLog({
                                traceId,
                                operation: "deleteCharacter:storageDelete",
                                status: "warning",
                                characterId: resolvedCharId,
                                mediaId,
                                message: storageErr?.message,
                            });
                        }
                    }
                }
            }

            await this.db.characters.deleteById(resolvedCharId);

            crudOperationLog({
                traceId,
                operation: "deleteCharacter",
                status: "ok",
                durationMs: Date.now() - start,
                characterId: resolvedCharId,
                unlinkedMediaCount,
                deletedOrphanCount,
            });

            return {
                characterId: resolvedCharId,
                workflowId: resolvedCharId,
                unlinkedMediaCount,
                deletedOrphanCount,
                deletedMediaCount: deletedOrphanCount,
                storageFailures,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "deleteCharacter",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    // ── /v1 Headless API Methods ─────────────────────────────────────────────

    /**
     * Keyset-paginated character listing for `/v1/characters`.
     * - `projectId === "default"` -> resolves via injected `resolveProjectId`
     * - explicit `projectId` -> verified via `assertOwns("project", projectId, userId)`
     * - omitted `projectId` -> user-wide listing
     */
    async listCharacters({
        userId,
        projectId = null,
        favorited = undefined,
        limit = 20,
        cursor = null,
    } = {}) {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "listCharacters",
            });
        }

        const { limit: safeLimit, decodedCursor } = parsePaginationParams(
            { limit, cursor },
            { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
        );

        const resolvedProjectId = await this._resolveProjectIdForList({ projectId, userId });

        const { items, hasMore, nextCursor } = await this.db.characters.listPaginated({
            userId,
            projectId: resolvedProjectId,
            favorited,
            limit: safeLimit,
            decodedCursor,
        });

        const mediaByCharId = await this._hydrateBatchCharacterLinks(items);
        const data = items.map((char) => toV1CharacterDto(char, mediaByCharId.get(char.id) || []));

        return {
            data,
            meta: {
                limit: safeLimit,
                has_more: Boolean(hasMore),
                next_cursor: nextCursor ?? null,
            },
        };
    }

    /**
     * Retrieves a single hydrated v1 Character DTO (`404` if missing or foreign).
     */
    async getCharacterV1({ characterId, userId } = {}) {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "getCharacterV1",
            });
        }
        if (!characterId) {
            throw new CrudServiceError("characterId is required", {
                statusCode: 400,
                errorCode: "VALIDATION_ERROR",
                operation: "getCharacterV1",
            });
        }

        await this.assertOwns("character", characterId, userId);

        const char = await this.db.characters.findByCharacterId(characterId);
        if (!char) {
            throw new CrudServiceError("Character not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                operation: "getCharacterV1",
            });
        }

        const mediaRows = await this._hydrateCharacterLinks(char.id);
        return toV1CharacterDto(char, mediaRows);
    }

    async getCharacter(params) {
        return this.getCharacterV1(params);
    }

    /**
     * Pure synchronous CRUD character creation for `POST /v1/characters`.
     * ZERO automatic AI sheet generation or billing side-effects!
     * Resolves optional `projectId` via injected `resolveProjectId`, optionally attaches
     * `sheetMediaId` (owned) or `source` (multipart/URL/base64) with `role: "sheet"`.
     */
    async createCharacterV1({
        userId,
        name,
        description = null,
        projectId = null,
        profile = null,
        favorited = false,
        sheetMediaId = null,
        source = null,
    } = {}) {
        const traceId = randomUUID();
        const start = Date.now();
        crudOperationLog({ traceId, operation: "createCharacterV1", projectId });

        try {
            if (!userId || userId === "anonymous") {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "createCharacterV1",
                });
            }

            const cleanName = typeof name === "string" ? name.trim() : "";
            if (!cleanName) {
                const err = new SharedValidationError("invalid_parameter", "name is required.", {
                    statusCode: 400,
                    context: { param: "name" },
                });
                err.param = "name";
                throw err;
            }

            const cleanSheetMediaId =
                typeof sheetMediaId === "string" && sheetMediaId.trim() ? sheetMediaId.trim() : null;
            const hasSource = source !== null && source !== undefined && source !== "";
            if (cleanSheetMediaId && hasSource) {
                const err = new SharedValidationError(
                    "invalid_parameter",
                    "Provide either sheet_media_id or a sheet media source, not both.",
                    { statusCode: 400, context: { param: "sheet_media_id" } }
                );
                err.param = "sheet_media_id";
                throw err;
            }

            const targetProjectId = await this._resolveProjectIdForWrite({
                projectId,
                userId,
                operation: "createCharacterV1",
            });

            if (cleanSheetMediaId) {
                await this.assertOwns("media", cleanSheetMediaId, userId);
            }

            const characterId = randomUUID();
            const nowIso = new Date().toISOString();
            const normalizedDesc =
                description === null || description === undefined ? null : String(description).trim();
            const cleanProfile = pickCleanProfile(profile);

            const upsertPayload = {
                id: characterId,
                project_id: targetProjectId,
                user_id: userId,
                name: cleanName,
                description: normalizedDesc,
                is_favorited: Boolean(favorited),
                profile: cleanProfile,
                created_at: nowIso,
                updated_at: nowIso,
            };

            const createdChar = (await this.db.characters.upsert(upsertPayload)) || upsertPayload;
            const attachedMedia = [];

            if (cleanSheetMediaId || hasSource) {
                try {
                    if (typeof this.mediaService.addMedia === "function") {
                        const attached = await this.mediaService.addMedia({
                            characterId: createdChar.id || characterId,
                            userId,
                            projectId: hasSource ? targetProjectId : null,
                            mediaId: cleanSheetMediaId,
                            source: hasSource ? source : null,
                            role: "sheet",
                        });
                        if (attached) attachedMedia.push(attached);
                    } else {
                        const isBinaryFile =
                            hasSource &&
                            (Buffer.isBuffer(source) ||
                                (typeof source === "object" && Buffer.isBuffer(source.buffer)));
                        const sheetRes = await this.mediaService.uploadSheetMedia({
                            characterId: createdChar.id || characterId,
                            userId,
                            projectId: targetProjectId,
                            mediaId: cleanSheetMediaId,
                            file: isBinaryFile ? source : null,
                            imageUrl: hasSource && !isBinaryFile ? source : null,
                        });
                        if (sheetRes?.media) attachedMedia.push(sheetRes.media);
                    }
                } catch (attachErr) {
                    if (typeof this.db.characters?.deleteById === "function") {
                        await this.db.characters.deleteById(createdChar.id || characterId).catch(() => {});
                    }
                    throw attachErr;
                }
            }

            crudOperationLog({
                traceId,
                operation: "createCharacterV1",
                status: "ok",
                durationMs: Date.now() - start,
                characterId: createdChar.id || characterId,
            });

            return toV1CharacterDto(
                {
                    ...upsertPayload,
                    ...createdChar,
                    profile: createdChar.profile ?? cleanProfile,
                    created_at: createdChar.created_at ?? nowIso,
                    updated_at: createdChar.updated_at ?? nowIso,
                },
                attachedMedia
            );
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "createCharacterV1",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Partial update for `PATCH /v1/characters/:id` returning canonical v1 Character DTO.
     */
    async updateCharacterV1({
        characterId,
        userId,
        name = undefined,
        description = undefined,
        favorited = undefined,
        profile = undefined,
    } = {}) {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "updateCharacterV1",
            });
        }

        const updates = {};
        if (name !== undefined) updates.name = name;
        if (description !== undefined) updates.description = description;
        if (favorited !== undefined) updates.favorited = Boolean(favorited);
        if (profile !== undefined) updates.profile = pickCleanProfile(profile);

        const { character: updatedChar } = await this.updateCharacter({
            characterId,
            updates,
            userId,
        });

        const mediaRows = await this._hydrateCharacterLinks(updatedChar.id || characterId);
        return toV1CharacterDto(updatedChar, mediaRows);
    }

    /**
     * Deletes a character after enforcing the `409 media_processing` in-flight guard
     * and returns the canonical v1 delete receipt.
     */
    async deleteCharacterV1({ characterId, userId } = {}) {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "deleteCharacterV1",
            });
        }

        const res = await this.deleteCharacter({ characterId, userId });
        return {
            id: res.characterId,
            deleted: true,
            unlinked_media_count: res.unlinkedMediaCount,
            reaped_media_count: res.deletedOrphanCount,
        };
    }

    async addMediaV1({ characterId, userId, mediaId = null, source = null, role = "detail" } = {}) {
        return await this.mediaService.addMedia({ characterId, userId, mediaId, source, role });
    }

    async removeMediaV1({ characterId, mediaId, userId } = {}) {
        return await this.mediaService.removeMedia({ characterId, mediaId, userId });
    }

    /**
     * Explicit async 3-view turnaround sheet generation for `POST /v1/characters/:id/generate-sheet`.
     */
    async generateCharacterSheetV1({
        characterId,
        userId,
        prompt = undefined,
        references = [],
        webhookUrl = null,
    } = {}) {
        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                operation: "generateCharacterSheetV1",
            });
        }
        if (!characterId) {
            throw new CrudServiceError("characterId is required", {
                statusCode: 400,
                errorCode: "VALIDATION_ERROR",
                operation: "generateCharacterSheetV1",
            });
        }

        await this.assertOwns("character", characterId, userId);

        const existingChar = await this.db.characters.findByCharacterId(characterId);
        if (!existingChar) {
            throw new CrudServiceError("Character not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                operation: "generateCharacterSheetV1",
            });
        }

        const sanitizedReferences = toMediaIdList(references);
        for (const refId of sanitizedReferences) {
            if (!refId.startsWith("http")) {
                await this.assertOwnsAny(["character", "media", "element", "workflow"], refId.trim(), userId);
            }
        }

        const resolvedCharId = existingChar.id || characterId;
        const targetProjectId = existingChar.project_id;
        const charName = existingChar.name || "Untitled Character";
        const trimmedPrompt = typeof prompt === "string" ? prompt.trim() : "";
        const effectivePrompt = trimmedPrompt || existingChar.description || charName;

        if (trimmedPrompt && trimmedPrompt !== existingChar.description) {
            await this.updateCharacter({
                characterId: resolvedCharId,
                updates: { description: trimmedPrompt },
                userId,
            }).catch(() => null);
        }

        const genResult = await this.generationService.enqueueSheetGeneration({
            characterId: resolvedCharId,
            prompt: effectivePrompt,
            references: sanitizedReferences,
            projectId: targetProjectId,
            userId,
            name: charName,
            webhookUrl: webhookUrl || null,
            throwOnInsufficientCredits: true,
        });

        const generationId = genResult.executionId || genResult.taskId || null;
        return {
            generation_id: generationId,
            character_id: resolvedCharId,
            media_id: genResult.placeholderMedia?.id || null,
            status: "queued",
            poll_url: generationId ? `/v1/generations/${generationId}` : null,
        };
    }

    // ── Media Delegations ────────────────────────────────────────────────────

    async setCharacterSheetMedia(params) {
        return await this.mediaService.uploadSheetMedia(params);
    }

    async addMediaToCharacter(params) {
        return await this.mediaService.uploadDetailMedia(params);
    }

    async removeMediaFromCharacter(params) {
        return await this.mediaService.removeDetailMedia(params);
    }

    // ── AI Generation Delegations ────────────────────────────────────────────

    /**
     * Generate or regenerate turnaround sheet directly on the standalone character.
     */
    async generateCharacterSheet({ characterId, prompt, references, projectId, userId }) {
        if (!userId) {
            throw new CrudServiceError("userId is required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
            });
        }

        await this.assertOwns("character", characterId, userId);
        if (projectId) {
            await this.assertOwns("project", projectId, userId);
        }

        const sanitizedReferences = toMediaIdList(references);
        for (const refId of sanitizedReferences) {
            if (!refId.startsWith("http")) {
                await this.assertOwnsAny(["character", "media", "element", "workflow"], refId.trim(), userId);
            }
        }

        const existingChar = await this.db.characters.findByCharacterId(characterId).catch(() => null);
        const resolvedCharId = existingChar?.id || characterId;
        const targetProjectId = projectId || existingChar?.project_id;
        const charName = existingChar?.name || existingChar?.title || "Untitled Character";
        const effectivePrompt =
            (prompt && prompt.trim()) ||
            existingChar?.description ||
            existingChar?.character_info ||
            charName;

        // If prompt was updated, synchronize character entity
        if (prompt && prompt.trim() && prompt.trim() !== existingChar?.description) {
            await this.updateCharacter({
                characterId: resolvedCharId,
                updates: { description: prompt.trim() },
                userId,
            }).catch(() => null);
        }

        return await this.generationService.enqueueSheetGeneration({
            characterId: resolvedCharId,
            prompt: effectivePrompt,
            references: sanitizedReferences,
            projectId: targetProjectId,
            userId,
            name: charName,
        });
    }

    /**
     * Generate an evocative character prompt using the AI Art Director
     */
    async generateDescription(params) {
        return await this.generationService.generateDescription(params);
    }
}

export default CharacterService;
