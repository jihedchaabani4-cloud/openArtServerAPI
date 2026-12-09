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
import { crudOperationLog, CrudServiceError, createLogger } from "#shared";
import { CharacterGenerationService } from "./CharacterGenerationService.js";
import { characterMediaRepository } from "../db/CharacterMediaRepository.js";
import { CharactersError } from "../errors.js";
import {
    assertOwns as defaultAssertOwns,
    assertOwnsAny as defaultAssertOwnsAny,
    toMediaIdList,
} from "#identity/tools";

const logger = createLogger("character-service");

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
     */
    constructor({
        db,
        workflowDispatcher,
        mediaService,
        generationService,
        storageService = null,
        assertOwns = defaultAssertOwns,
        assertOwnsAny = defaultAssertOwnsAny,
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
        this.generationService = generationService || new CharacterGenerationService({
            db,
            workflowDispatcher: workflowDispatcher || null,
        });
    }

    _getCharMediaRepo() {
        return this.db?.characterMedia || characterMediaRepository;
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
                charUpdates.description = String(descVal || "").trim();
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
