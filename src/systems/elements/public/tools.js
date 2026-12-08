/**
 * System 7: Elements — Public Tools Gateway Shim (#elements/tools)
 *
 * Thin compatibility re-export shim pointing to #media/tools during
 * expand-and-contract consolidation into System 4 (Media).
 */

export {
    configureElements,
    getElementPromptContext,
    validateElementsExist,
    ElementService,
    ElementMediaService,
    ElementAnalysisService,
    ElementRepository,
    ElementMediaRepository,
    ElementsError,
    ElementsValidationError,
    ElementsNotFoundError,
    ElementsConflictError,
    ElementsUnauthorizedError,
} from "#media/tools";
