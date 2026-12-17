/**
 * System 8: Workspace — Typed Errors (Rule 8)
 *
 * Base error extends AppError from #shared following platform conventions.
 * Every error carries standard code, statusCode, category, and safe public messages.
 */
import { AppError } from "#shared";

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
