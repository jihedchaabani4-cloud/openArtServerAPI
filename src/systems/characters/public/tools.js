/**
 * System 6: Characters — Public Tools Gateway (#characters/tools)
 *
 * Compatibility re-export shim delegating to #media/tools during the media consolidation expand phase.
 */

export {
    configureCharacters,
    getCharacterPromptContext,
    validateCharacterExists,
    CharacterService,
    CharacterMediaService,
    CharacterRepository,
    CharacterMediaRepository,
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
} from "#media/tools";
