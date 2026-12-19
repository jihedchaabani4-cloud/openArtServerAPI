/**
 * Unified Workspace System Error Hierarchy (ADR-0019)
 *
 * Preserves all Workspace, Folder, Media, Storage, and Ingestion typed error
 * classes in one canonical leaf file so every peer module can import `../errors.js`
 * without introducing cross-module dependencies (Rule R10, Rule R14).
 */
import { AppError } from "#shared";

// ── Workspace & Folder Typed Errors ──────────────────────────────────────────

export class WorkspaceError extends AppError {
    constructor(codeOrMessage = "WORKSPACE_ERROR", messageOrOptions = "Internal workspace error", opts = {}) {
        let code = "WORKSPACE_ERROR";
        let message = "Internal workspace error";
        let options = {};

        if (typeof messageOrOptions === "string") {
            code = codeOrMessage;
            message = messageOrOptions;
            options = opts || {};
        } else if (typeof messageOrOptions === "number") {
            message = codeOrMessage;
            options = { statusCode: messageOrOptions, ...(opts || {}) };
        } else if (typeof messageOrOptions === "object" && messageOrOptions !== null) {
            message = codeOrMessage;
            options = messageOrOptions;
        } else {
            message = codeOrMessage;
        }

        const statusCode = options.statusCode || 500;
        super(code, message, {
            type: options.type || "OPERATIONAL",
            category: options.category || "SERVER_FAULT",
            statusCode,
            retryable: options.retryable || false,
            billingAction: options.billingAction || "NONE",
            context: options.context || {},
        });
        this.name = this.constructor.name;
        this.errorCode = code;
    }
}

export class WorkspaceValidationError extends WorkspaceError {
    constructor(message = "Invalid workspace parameters", { field = null, param = null, code = "WORKSPACE_VALIDATION_ERROR", context = {}, details = undefined } = {}) {
        const resolvedParam = param || field || undefined;
        super(code, message, {
            type: "OPERATIONAL",
            category: "USER_FAULT",
            statusCode: 400,
            retryable: false,
            billingAction: "NONE",
            context: { ...(field ? { field } : {}), ...(resolvedParam ? { param: resolvedParam } : {}), ...context },
        });
        this.name = "WorkspaceValidationError";
        this.code = code;
        this.errorCode = code;
        this.safeMessage = message;
        this.field = field;
        if (resolvedParam) this.param = resolvedParam;
        if (details) this.details = details;
    }
}

export class WorkspaceNotFoundError extends WorkspaceError {
    constructor(message = "Workspace resource not found", { resourceId = null, code = "WORKSPACE_NOT_FOUND", context = {} } = {}) {
        super(code, message, {
            type: "OPERATIONAL",
            category: "USER_FAULT",
            statusCode: 404,
            retryable: false,
            billingAction: "NONE",
            context: { resourceId, ...context },
        });
        this.name = "WorkspaceNotFoundError";
        this.code = code;
        this.errorCode = code;
        this.safeMessage = message;
        this.resourceId = resourceId;
    }
}

export class WorkspaceConflictError extends WorkspaceError {
    constructor(message = "Workspace conflict or quota reached", { code = "WORKSPACE_CONFLICT", context = {}, details = undefined } = {}) {
        super(code, message, {
            type: "OPERATIONAL",
            category: "USER_FAULT",
            statusCode: 409,
            retryable: false,
            billingAction: "NONE",
            context,
        });
        this.name = "WorkspaceConflictError";
        this.code = code;
        this.errorCode = code;
        this.safeMessage = message;
        if (details) this.details = details;
    }
}

export class WorkspaceUnauthorizedError extends WorkspaceError {
    constructor(message = "Unauthorized access to workspace resource", { resourceId = null, userId = null, context = {} } = {}) {
        super("WORKSPACE_UNAUTHORIZED", message, {
            type: "OPERATIONAL",
            category: "USER_FAULT",
            statusCode: 403,
            retryable: false,
            billingAction: "NONE",
            context: { resourceId, userId, ...context },
        });
        this.name = "WorkspaceUnauthorizedError";
        this.errorCode = "WORKSPACE_UNAUTHORIZED";
        this.safeMessage = "You do not have access to this workspace resource";
    }
}

/**
 * Domain error class for folder tree & lifecycle validations with structured status and error codes.
 */
export class FolderError extends AppError {
    constructor(message, statusCode = 400, errorCode = "FOLDER_ERROR", options = {}) {
        super(message, statusCode, { code: errorCode, ...options });
        this.name = "FolderError";
        this.code = errorCode;
        this.errorCode = errorCode;
        if (options.param) this.param = options.param;
        if (options.details) this.details = options.details;
    }
}

// ── Media & Asset Typed Errors ───────────────────────────────────────────────

export class MediaError extends AppError {
    constructor(code, message, {
        statusCode = 500,
        status = statusCode,
        category = "SERVER_FAULT",
        type = "OPERATIONAL",
        retryable = false,
        billingAction = "NONE",
        userMessage = null,
        isInternal = undefined,
        context = {},
    } = {}) {
        super(code, message, {
            statusCode,
            category,
            type,
            retryable,
            billingAction,
            context,
        });
        this.name = this.constructor.name;
        this.errorCode = code;
        this.status = status;
        if (userMessage !== null) this.userMessage = userMessage;
        if (isInternal !== undefined) this.isInternal = isInternal;
    }
}

export class MediaValidationError extends MediaError {
    constructor(message, { field = null, context = {} } = {}) {
        super("MEDIA_VALIDATION_ERROR", message, {
            statusCode: 400,
            category: "USER_FAULT",
            type: "OPERATIONAL",
            retryable: false,
            billingAction: "NONE",
            context: field ? { field, ...context } : context,
        });
        this.errorCode = "VALIDATION_ERROR";
        this.safeMessage = message;
        this.field = field;
    }
}

export class MediaNotFoundError extends MediaError {
    constructor(message = "Media not found", { resourceId = null, context = {} } = {}) {
        super("NOT_FOUND", message, {
            statusCode: 404,
            category: "USER_FAULT",
            type: "OPERATIONAL",
            retryable: false,
            billingAction: "NONE",
            context: resourceId ? { resourceId, ...context } : context,
        });
        this.errorCode = "NOT_FOUND";
        this.safeMessage = message;
        this.resourceId = resourceId;
    }
}

export class MediaConflictError extends MediaError {
    constructor(
        message = "Cannot delete media while it is still processing",
        {
            code = "MEDIA_PROCESSING",
            errorCode = code,
            statusCode = 409,
            context = {},
        } = {}
    ) {
        super(code, message, {
            statusCode,
            category: "USER_FAULT",
            type: "OPERATIONAL",
            retryable: false,
            billingAction: "NONE",
            context,
        });
        this.errorCode = errorCode;
        this.safeMessage = message;
    }
}

export class MediaStorageError extends MediaError {
    constructor(message, { context = {}, retryable = false } = {}) {
        super("MEDIA_STORAGE_ERROR", message, {
            statusCode: 502,
            category: "DOWNSTREAM_FAULT",
            type: "OPERATIONAL",
            retryable,
            billingAction: "NONE",
            context,
        });
        this.errorCode = "STORAGE_UPLOAD_ERROR";
        this.safeMessage = message;
    }
}

export class MediaUploadError extends MediaError {
    constructor(message, { statusCode = 502, code = "STORAGE_UPLOAD_ERROR", context = {} } = {}) {
        super(code, message, {
            statusCode,
            category: "DOWNSTREAM_FAULT",
            type: "OPERATIONAL",
            retryable: false,
            billingAction: "NONE",
            context,
        });
        this.errorCode = code;
        this.safeMessage = message;
    }
}

export class MediaQuotaError extends MediaError {
    constructor(message, { context = {} } = {}) {
        super("LIMIT_EXCEEDED", message, {
            statusCode: 400,
            category: "USER_FAULT",
            type: "OPERATIONAL",
            retryable: false,
            billingAction: "NONE",
            context,
        });
        this.errorCode = "LIMIT_EXCEEDED";
        this.safeMessage = message;
    }
}

// ── Storage Typed Errors ─────────────────────────────────────────────────────

export class StorageError extends AppError {
    constructor(code, message, {
        type = "OPERATIONAL",
        category = "SERVER_FAULT",
        statusCode = 500,
        retryable = false,
        billingAction = "NONE",
        context = {},
    } = {}) {
        super(code, message, {
            type,
            category,
            statusCode,
            retryable,
            billingAction,
            context,
        });
        this.name = this.constructor.name;
    }
}

export class StorageValidationError extends StorageError {
    constructor(message, { context = {} } = {}) {
        super("STORAGE_VALIDATION_ERROR", message, {
            type: "OPERATIONAL",
            category: "USER_FAULT",
            statusCode: 400,
            retryable: false,
            billingAction: "NONE",
            context,
        });
        this.name = "StorageValidationError";
        this.errorCode = "VALIDATION_ERROR";
        this.safeMessage = message;
    }
}

// ── Media Upload Ingestion Errors (ADR-0012) ─────────────────────────────────

export class ValidationError extends MediaError {
    constructor(message, { statusCode = 400, code = "VALIDATION_ERROR", ...fields } = {}) {
        const {
            context = {},
            errorCode = code,
            safeMessage = message,
            category = "USER_FAULT",
            type = "OPERATIONAL",
            retryable = false,
            billingAction = "NONE",
            ...extraFields
        } = fields;
        super(code, message, {
            statusCode,
            category,
            type,
            retryable,
            billingAction,
            context: context && typeof context === "object" ? context : {},
        });
        this.name = "ValidationError";
        this.statusCode = statusCode;
        this.code = code;
        this.errorCode = errorCode;
        this.safeMessage = safeMessage;
        Object.assign(this, extraFields);
    }
}

export class UploadError extends MediaError {
    constructor(message, { statusCode = 502, code = "STORAGE_UPLOAD_ERROR", ...fields } = {}) {
        const {
            context = {},
            errorCode = code,
            safeMessage = message,
            category = "DOWNSTREAM_FAULT",
            type = "OPERATIONAL",
            retryable = false,
            billingAction = "NONE",
            ...extraFields
        } = fields;
        super(code, message, {
            statusCode,
            category,
            type,
            retryable,
            billingAction,
            context: context && typeof context === "object" ? context : {},
        });
        this.name = "UploadError";
        this.statusCode = statusCode;
        this.code = code;
        this.errorCode = errorCode;
        this.safeMessage = safeMessage;
        Object.assign(this, extraFields);
    }
}

export class QuotaError extends MediaError {
    constructor(message, { statusCode = 400, code = "LIMIT_EXCEEDED", ...fields } = {}) {
        const {
            context = {},
            errorCode = code,
            safeMessage = message,
            category = "USER_FAULT",
            type = "OPERATIONAL",
            retryable = false,
            billingAction = "NONE",
            ...extraFields
        } = fields;
        super(code, message, {
            statusCode,
            category,
            type,
            retryable,
            billingAction,
            context: context && typeof context === "object" ? context : {},
        });
        this.name = "QuotaError";
        this.statusCode = statusCode;
        this.code = code;
        this.errorCode = errorCode;
        this.safeMessage = safeMessage;
        Object.assign(this, extraFields);
    }
}

export const WORKFLOW_REFERENCE_QUOTA_PREFIX = "Maximum ";
export const WORKFLOW_REFERENCE_QUOTA_PATTERN = /Maximum\s+\d+\s+reference\s+images\s+allowed/i;

export function formatWorkflowReferenceQuotaMessage(maxAllowed, currentCount) {
    return `Maximum ${maxAllowed} reference images allowed per element. Current: ${currentCount}`;
}

const QUOTA_EXCEEDED_HINTS = new Set([
    "workflow_media_quota_exceeded",
    "character_media_quota_exceeded",
    "element_media_quota_exceeded",
]);

const ROLE_CHECK_CONSTRAINTS = [
    "asset_media_role_check",
    "workflow_media_role_check",
    "character_media_role_check",
];

export function isWorkflowReferenceQuotaError(err) {
    if (!err) return false;
    if (err.errorCode === "LIMIT_EXCEEDED" || err.code === "LIMIT_EXCEEDED") return true;
    if (QUOTA_EXCEEDED_HINTS.has(err.hint)) return true;
    const msg = String(err.message || "");
    const stderr = String(err.stderr || "");
    for (const hint of QUOTA_EXCEEDED_HINTS) {
        if (msg.includes(hint) || stderr.includes(hint)) return true;
    }
    for (const constraint of ROLE_CHECK_CONSTRAINTS) {
        if (msg.includes(constraint) || stderr.includes(constraint)) return false;
    }
    if (err.code === "23514" || msg.includes("23514") || WORKFLOW_REFERENCE_QUOTA_PATTERN.test(msg)) {
        return WORKFLOW_REFERENCE_QUOTA_PATTERN.test(msg) || WORKFLOW_REFERENCE_QUOTA_PATTERN.test(stderr);
    }
    return false;
}

export function createPayloadTooLargeError(actualBytes, limitBytes, prefix = "[SourceReader] File size") {
    const maxMB = (limitBytes / (1024 * 1024)).toFixed(1);
    const actualMB = (actualBytes / (1024 * 1024)).toFixed(1);
    return new ValidationError(
        `${prefix} is too large (${actualMB}MB). Maximum allowed is ${maxMB}MB.`,
        { statusCode: 413, code: "PAYLOAD_TOO_LARGE" }
    );
}

export default {
    WorkspaceError,
    WorkspaceValidationError,
    WorkspaceNotFoundError,
    WorkspaceConflictError,
    WorkspaceUnauthorizedError,
    FolderError,
    MediaError,
    MediaValidationError,
    MediaNotFoundError,
    MediaConflictError,
    MediaStorageError,
    MediaUploadError,
    MediaQuotaError,
    StorageError,
    StorageValidationError,
    ValidationError,
    UploadError,
    QuotaError,
    WORKFLOW_REFERENCE_QUOTA_PREFIX,
    WORKFLOW_REFERENCE_QUOTA_PATTERN,
    formatWorkflowReferenceQuotaMessage,
    isWorkflowReferenceQuotaError,
    createPayloadTooLargeError,
};
