/**
 * @owns System 6: Characters
 * CharacterGenerationService
 * Dedicated Domain Service owning character AI generation orchestration:
 * - WorkflowDispatchService job dispatching for character 3-view turnaround sheet ("character-sheet-v3")
 * - LLM prompt generation for Haute-Couture character concepts
 * - Direct `character_media` placeholder linking with polymorphic target context (zero `workflow` container)
 */

import { randomUUID } from "node:crypto";
import { executeLLM } from "#models/tools";
import { crudOperationLog, CrudServiceError } from "#shared";
import { toMediaIdList } from "#identity/tools";
import { getMediaRepository, MEDIA_WORKFLOW_STATUS } from "../../media/tools.js";
import { characterMediaRepository } from "../db/CharacterMediaRepository.js";
import { CharactersError } from "../errors.js";

const CHARACTER_GENERATOR_SYSTEM_PROMPT = `
You are an elite haute-couture AI Art Director and Master Character Designer for high-budget cinematic films and editorial fashion houses.
Your task: Given a character concept, archetype, or brief description (such as "The Eccentric", "The Botanical Visionary", "The Wicked", or a custom user prompt), generate an ultra-rich, highly descriptive, editorial character description.

Focus heavily on:
1. Facial geometry, anatomical features, skin texture, and unique biological/sub-dermal details.
2. Architectural hair/headpiece design and editorial posture.
3. Outfit materials, structural tailoring, fabrics (waxy leaves, felted wool, translucent fibers, wet-look surfaces).
4. Cinematic lighting, color mood, and authoritative visual presence.

CRITICAL OUTPUT REQUIREMENT:
You MUST return your response as a valid JSON object with this schema:
{
  "title": "A short 2-4 word evocative character name/title",
  "description": "A 3-5 sentence ultra-detailed, editorial character description ready for high-end AI generation.",
  "keywords": ["5-10 concise factual visual identity keywords"]
}
Do NOT include any markdown code blocks or extra text outside the JSON object.
`;

export class CharacterGenerationService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db                   - Repository map (db.characters, db.characterMedia, db.media)
     * @param {Object} [deps.workflowDispatcher] - WorkflowDispatchService instance for job queueing
     */
    constructor({ db, workflowDispatcher } = {}) {
        this.db = db;
        this.workflowDispatcher = workflowDispatcher || null;
    }

    _getCharMediaRepo() {
        return this.db?.characterMedia || characterMediaRepository;
    }

    async _updatePlaceholderStatus(mediaId, { status, errorMessage }) {
        if (!mediaId) return;
        if (this.db?.media?.updateMedia) {
            await this.db.media.updateMedia(mediaId, {
                status,
                error_message: errorMessage,
            }).catch(() => {});
            return;
        }
        if (status === "failed") {
            try {
                const repo = getMediaRepository();
                const finalMessage = errorMessage || "MEDIA_FAILED";
                if (typeof repo?.findById === "function") {
                    const existing = await repo.findById(mediaId).catch(() => null);
                    if (existing?.status === MEDIA_WORKFLOW_STATUS.SUCCESS) {
                        return;
                    }
                }
                if (typeof repo?.failMediaIfNotSuccess === "function") {
                    await repo.failMediaIfNotSuccess(mediaId, finalMessage).catch(() => {});
                } else if (typeof repo?.updateFields === "function") {
                    await repo.updateFields(mediaId, {
                        status: "failed",
                        error_message: finalMessage,
                    }).catch(() => {});
                }
            } catch {
                // Best-effort placeholder failure update
            }
        }
    }

    /**
     * Prepare input, create pending media linked in `character_media`, and dispatch
     * background UseCase job ("character-sheet-v3") with polymorphic target context.
     */
    async enqueueSheetGeneration({
        characterId,
        workflowId,
        prompt,
        references = [],
        projectId,
        userId,
        name,
        webhookUrl = null,
        throwOnInsufficientCredits = false,
    }) {
        const traceId = randomUUID();
        const start = Date.now();
        const targetCharId = characterId || workflowId;

        crudOperationLog({ traceId, operation: "enqueueSheetGeneration", characterId: targetCharId });

        let placeholderMedia = null;
        let placeholderCompensated = false;
        try {
            if (!targetCharId) {
                throw new CrudServiceError("characterId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "enqueueSheetGeneration",
                });
            }

            const charName = name?.trim() || prompt?.slice(0, 40) || "Untitled Character";
            const charPrompt = prompt?.trim() || charName;
            const charMediaRepo = this._getCharMediaRepo();

            // 1. Create pending media record and link directly in `character_media`
            try {
                if (this.db?.media?.createMedia) {
                    placeholderMedia = await this.db.media.createMedia({
                        project_id: projectId,
                        ...(userId ? { user_id: userId } : {}),
                        step_id: "image_generation",
                        status: "processing",
                        url: null,
                        width: 1344,
                        height: 768,
                    });
                } else {
                    const repo = getMediaRepository();
                    const created = await repo.createMedia({
                        project_id: projectId,
                        ...(userId ? { user_id: userId } : {}),
                        step_id: "image_generation",
                        status: "processing",
                        url: null,
                        width: 1344,
                        height: 768,
                    });
                    placeholderMedia = {
                        id: created.id,
                        project_id: created.project_id || projectId,
                        step_id: created.step_id || "image_generation",
                        status: created.status || "processing",
                        url: null,
                        width: created.width || 1344,
                        height: created.height || 768,
                    };
                }

                const linkResult = await charMediaRepo.attachMedia({
                    characterId: targetCharId,
                    mediaId: placeholderMedia?.id,
                    role: "sheet",
                });
                if (!linkResult) {
                    throw new CharactersError(
                        "CHARACTERS_MEDIA_LINK_FAILED",
                        `Failed to link placeholder media ${placeholderMedia?.id} to character ${targetCharId}`,
                        { context: { mediaId: placeholderMedia?.id, characterId: targetCharId } }
                    );
                }
            } catch (mediaErr) {
                if (placeholderMedia?.id) {
                    placeholderCompensated = true;
                    await this._updatePlaceholderStatus(placeholderMedia.id, {
                        status: "failed",
                        errorMessage: mediaErr.message || "Failed to link character media",
                    });
                }
                crudOperationLog({
                    traceId,
                    operation: "enqueueSheetGeneration:placeholderMedia",
                    status: "error",
                    characterId: targetCharId,
                    message: mediaErr.message,
                });
                throw mediaErr;
            }

            const mediaId = placeholderMedia?.id || null;
            const serverMediaIds = mediaId ? [mediaId] : [];

            // 2. Prepare Direct UseCase Runtime Input with verified polymorphic target context
            const runtimeInput = {
                project_id: projectId,
                target_type: "character",
                target_id: targetCharId,
                character_id: targetCharId,
                media_id: mediaId,
                serverMediaIds,
                serverProjectId: projectId,
                prompt: charPrompt,
                references: toMediaIdList(references),
                characters: [{ name: charName, description: charPrompt }],
                verify_ownership: false,
                ...(webhookUrl ? { webhook_url: webhookUrl } : {}),
            };

            // 3. Dispatch workflow job via WorkflowDispatchService (no container workflow_id needed)
            let taskId = null;
            let hasSufficientCredits = true;
            let creditErrorMsg = null;

            if (this.workflowDispatcher) {
                const executionId = randomUUID();
                try {
                    const prepared = await this.workflowDispatcher.dispatch({
                        useCaseId: "character-sheet-v3",
                        input: runtimeInput,
                        userId,
                        executionId,
                        traceId,
                        serverContext: {
                            targetType: "character",
                            targetId: targetCharId,
                            characterId: targetCharId,
                            mediaIds: serverMediaIds,
                            projectId,
                            ...(webhookUrl ? { webhookUrl } : {}),
                        },
                    });
                    taskId = prepared?.executionId || prepared?.runId || prepared?.workflowRunId || executionId;
                } catch (serviceErr) {
                    const isInsufficientCredits =
                        serviceErr?.code === "INSUFFICIENT_FUNDS" ||
                        serviceErr?.code === "INSUFFICIENT_CREDITS" ||
                        serviceErr?.code === "BILLING_HOLD_REQUIRED";

                    if (isInsufficientCredits && throwOnInsufficientCredits !== true) {
                        crudOperationLog({
                            traceId,
                            operation: "enqueueSheetGeneration:credit",
                            status: "warning",
                            characterId: targetCharId,
                            message: serviceErr.message,
                        });
                        hasSufficientCredits = false;
                        creditErrorMsg = serviceErr.message;
                        if (placeholderMedia?.id) {
                            placeholderCompensated = true;
                            await this._updatePlaceholderStatus(placeholderMedia.id, {
                                status: "saved",
                                errorMessage: creditErrorMsg,
                            });
                        }
                    } else {
                        if (placeholderMedia?.id) {
                            placeholderCompensated = true;
                            await this._updatePlaceholderStatus(placeholderMedia.id, {
                                status: "failed",
                                errorMessage: serviceErr.message,
                            });
                        }
                        if (isInsufficientCredits && !serviceErr.statusCode) {
                            serviceErr.statusCode = 402;
                        }
                        throw serviceErr;
                    }
                }
            }

            crudOperationLog({
                traceId,
                operation: "enqueueSheetGeneration",
                status: "ok",
                durationMs: Date.now() - start,
                characterId: targetCharId,
                taskId,
            });

            return {
                ok: true,
                taskId,
                executionId: taskId,
                status: hasSufficientCredits ? "processing" : "saved",
                needsCredits: !hasSufficientCredits,
                message: hasSufficientCredits
                    ? "Character sheet generation initiated."
                    : (creditErrorMsg || "Character saved! Add credits to generate the visual sheet."),
                placeholderMedia,
            };
        } catch (err) {
            if (!placeholderCompensated && placeholderMedia?.id) {
                await this._updatePlaceholderStatus(placeholderMedia.id, {
                    status: "failed",
                    errorMessage: err.message || "Failed to prepare character sheet generation",
                });
            }
            crudOperationLog({
                traceId,
                operation: "enqueueSheetGeneration",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Generate an evocative character prompt using the AI Art Director
     */
    async generateDescription({ concept, archetype, style, userId = null } = {}) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "generateDescription" });

        try {
            const inputConcept = concept || archetype || "The Eccentric";
            const promptText = `Generate a masterwork character description for the concept: "${inputConcept}". ${
                style ? `Incorporate style influences: ${style}.` : ""
            }`;

            const result = await executeLLM({
                prompt: promptText,
                systemInstruction: CHARACTER_GENERATOR_SYSTEM_PROMPT,
                jsonMode: true,
                userId,
            });

            const parsed = result.json || {};
            const description =
                parsed.description ||
                result.raw ||
                "A visionary character with striking anatomical features and high-fashion editorial presence.";
            const title = parsed.title || inputConcept;
            const keywords = Array.isArray(parsed.keywords) ? parsed.keywords : [];

            crudOperationLog({
                traceId,
                operation: "generateDescription",
                status: "ok",
                durationMs: Date.now() - start,
            });

            return { title, description, keywords, model: result.model };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "generateDescription",
                status: "error",
                durationMs: Date.now() - start,
                message: err.message,
            });
            throw err;
        }
    }
}

export default CharacterGenerationService;
