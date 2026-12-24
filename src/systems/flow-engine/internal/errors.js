/**
 * System 7: Flow Engine — Typed Error Hierarchy (ADR-0021 / ADR-0022).
 *
 * Every error carries a closed `kind: "transient" | "permanent"` classification
 * aligned with `retryable === (kind === "transient")` and `billingAction: "NONE"` (ADR-0018).
 */
import { AppError } from "#shared";

function normalizeKind(kind, fallback = "permanent") {
  return kind === "transient" || kind === "permanent" ? kind : fallback;
}

export class FlowEngineError extends AppError {
  constructor(
    code = "FLOW_ENGINE_ERROR",
    message = "Flow engine error",
    {
      kind = "permanent",
      statusCode = 500,
      nodeId = null,
      context = {},
      cause = undefined,
    } = {}
  ) {
    const normalizedKind = normalizeKind(kind);
    const retryable = normalizedKind === "transient";
    super(code, message, {
      statusCode,
      type: "OPERATIONAL",
      category: statusCode >= 500 ? "SERVER_FAULT" : "USER_FAULT",
      retryable,
      billingAction: "NONE",
      context: nodeId ? { nodeId, ...context } : context,
    });
    this.name = this.constructor.name;
    this.kind = normalizedKind;
    this.nodeId = nodeId ?? null;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }

  toSummary() {
    return {
      code: this.code,
      kind: this.kind,
      message: this.message,
      nodeId: this.nodeId,
    };
  }
}

export class FlowValidationError extends FlowEngineError {
  constructor(
    message = "Flow validation failed",
    { code = "FLOW_VALIDATION_ERROR", statusCode = 400, nodeId = null, context = {}, cause } = {}
  ) {
    super(code, message, { kind: "permanent", statusCode, nodeId, context, cause });
  }
}

export class FlowForbiddenNodeError extends FlowEngineError {
  constructor(
    message = "System node execution is forbidden",
    { code = "FLOW_FORBIDDEN_NODE", nodeId = null, context = {}, cause } = {}
  ) {
    super(code, message, { kind: "permanent", statusCode: 403, nodeId, context, cause });
  }
}

export class FlowNotFoundError extends FlowEngineError {
  constructor(
    message = "Flow run not found",
    { code = "FLOW_NOT_FOUND", nodeId = null, context = {}, cause } = {}
  ) {
    super(code, message, { kind: "permanent", statusCode: 404, nodeId, context, cause });
  }
}

export class FlowExecutionError extends FlowEngineError {
  constructor(
    message = "Flow node execution failed",
    { code = "FLOW_EXECUTION_ERROR", kind = "permanent", statusCode, nodeId = null, context = {}, cause } = {}
  ) {
    const normalizedKind = normalizeKind(kind, "permanent");
    super(code, message, {
      kind: normalizedKind,
      statusCode: statusCode ?? (normalizedKind === "transient" ? 502 : 422),
      nodeId,
      context,
      cause,
    });
  }
}

export class FlowTimeoutError extends FlowEngineError {
  constructor(
    message = "Flow execution timed out",
    { code = "FLOW_TIMEOUT", nodeId = null, context = {}, cause } = {}
  ) {
    super(code, message, { kind: "transient", statusCode: 504, nodeId, context, cause });
  }
}

export class FlowInfrastructureError extends FlowEngineError {
  constructor(
    message = "Flow engine infrastructure unavailable",
    { code = "FLOW_INFRASTRUCTURE_ERROR", kind = "transient", statusCode, nodeId = null, context = {}, cause } = {}
  ) {
    const normalizedKind = normalizeKind(kind, "transient");
    super(code, message, {
      kind: normalizedKind,
      statusCode: statusCode ?? (normalizedKind === "transient" ? 503 : 500),
      nodeId,
      context,
      cause,
    });
  }
}

export function isFlowEngineError(err) {
  return err instanceof FlowEngineError;
}

export function isTransientFlowError(err) {
  return err instanceof FlowEngineError && err.kind === "transient";
}

export function serializeFlowError(err, fallbackNodeId = null) {
  if (err instanceof FlowEngineError) {
    return {
      code: err.code,
      kind: err.kind,
      message: err.message,
      nodeId: err.nodeId ?? fallbackNodeId ?? null,
    };
  }
  return {
    code: "FLOW_EXECUTION_ERROR",
    kind: "permanent",
    message: err instanceof Error && err.message ? err.message : "Flow execution failed",
    nodeId: fallbackNodeId ?? null,
  };
}
