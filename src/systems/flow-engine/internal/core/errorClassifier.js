/**
 * Pure error classification, safety redaction, and timer helpers for FlowExecutor (Rule R21).
 *
 * Imports ONLY `../errors.js` and `../schema/flowSchema.js` — zero IO, zero DB/Redis.
 */
import { FORBIDDEN_PROTOTYPE_KEYS } from "../schema/flowSchema.js";
import {
  FlowEngineError,
  FlowExecutionError,
  FlowForbiddenNodeError,
  FlowTimeoutError,
  FlowValidationError,
} from "../errors.js";

const TIMEOUT_ERROR_CODES = new Set([
  "PROVIDER_TIMEOUT",
  "FLOW_TIMEOUT",
  "FLOW_NODE_TIMEOUT",
  "FLOW_RUN_TIMEOUT",
  "TIMEOUT",
]);

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "RATE_LIMITED",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_TRANSIENT_ERROR",
  "PROVIDER_REQUEST_ERROR",
  "RESOURCE_EXHAUSTED",
  "UNAVAILABLE",
  "ABORT_ERR",
]);

const UNRECOVERABLE_ON_ERROR_CODES = new Set([
  "FLOW_FORBIDDEN_NODE",
  "FLOW_STOP_REQUESTED",
  "FLOW_RUN_TIMEOUT",
  "FLOW_UNKNOWN_NODE_TYPE",
  "FLOW_EXECUTION_BUDGET_EXCEEDED",
  "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED",
]);

export const MAX_SUBFLOW_ERROR_MESSAGE_LENGTH = 512;

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function setOwnProp(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}

export function assertNoForbiddenPrototypeKeys(value, callerNodeId, visited = new Set()) {
  if (value === null || typeof value !== "object") return;
  if (visited.has(value)) return;
  visited.add(value);
  for (const ownKey of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(ownKey)) {
      throw new FlowValidationError(
        `workflowJson contains forbidden prototype key "${ownKey}"`,
        {
          code: "FLOW_SUBFLOW_INVALID_TARGET",
          nodeId: callerNodeId,
          context: { key: ownKey },
        }
      );
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenPrototypeKeys(item, callerNodeId, visited);
    }
  } else if (isPlainObject(value)) {
    for (const child of Object.values(value)) {
      assertNoForbiddenPrototypeKeys(child, callerNodeId, visited);
    }
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function scrubChildNodeId(rawMessage, childNodeId) {
  let msg =
    typeof rawMessage === "string" && rawMessage.trim().length > 0
      ? rawMessage.trim()
      : "Subflow execution failed";
  if (typeof childNodeId === "string" && childNodeId.length > 0) {
    const escaped = escapeRegExp(childNodeId);
    msg = msg
      .replace(new RegExp(`Node\\s+["']${escaped}["']`, "g"), "Subflow step")
      .replace(new RegExp(`["']${escaped}["']`, "g"), "<subflow-node>")
      .replace(new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "g"), "<subflow-node>");
  }
  return msg;
}

export function capMessage(msg, maxLen = MAX_SUBFLOW_ERROR_MESSAGE_LENGTH) {
  if (msg.length <= maxLen) return msg;
  return `${msg.slice(0, maxLen - 3)}...`;
}

export function isRecoverableNodeError(classifiedErr, runSignalAborted) {
  if (runSignalAborted) return false;
  if (classifiedErr instanceof FlowForbiddenNodeError) return false;
  if (UNRECOVERABLE_ON_ERROR_CODES.has(classifiedErr?.code)) return false;
  return true;
}

export function isRetryableNodeError(classifiedErr, runSignalAborted) {
  if (!isRecoverableNodeError(classifiedErr, runSignalAborted)) return false;
  if (
    classifiedErr?.code === "FLOW_STOPPED_WITH_ERROR" ||
    classifiedErr?.code === "FLOW_SUBFLOW_INPUT_INVALID"
  ) {
    return false;
  }
  return classifiedErr?.kind === "transient";
}

export function sleepWithAbort(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function attachNodeIdToError(err, nodeId) {
  if (!(err instanceof FlowEngineError)) return err;
  if (err.nodeId || !nodeId) return err;
  if (err instanceof FlowTimeoutError) {
    return new FlowTimeoutError(err.message, { code: err.code, nodeId, cause: err });
  }
  if (err instanceof FlowForbiddenNodeError) {
    return new FlowForbiddenNodeError(err.message, { code: err.code, nodeId, cause: err });
  }
  if (err instanceof FlowValidationError) {
    return new FlowValidationError(err.message, { code: err.code, nodeId, cause: err });
  }
  return new FlowExecutionError(err.message, {
    code: err.code,
    kind: err.kind,
    statusCode: err.statusCode,
    nodeId,
    cause: err,
  });
}

export function classifyNodeError(err, nodeId) {
  if (err instanceof FlowEngineError) {
    return err;
  }

  const rawCode =
    typeof err?.code === "string" && err.code
      ? err.code
      : typeof err?.cause?.code === "string" && err.cause.code
        ? err.cause.code
        : "";
  const status = err?.statusCode ?? err?.status ?? err?.response?.status ?? null;
  const message = err instanceof Error && err.message ? err.message : "Flow node execution failed";

  if (TIMEOUT_ERROR_CODES.has(rawCode) || status === 504 || err?.name === "TimeoutError") {
    return new FlowTimeoutError(message, {
      code: "FLOW_NODE_TIMEOUT",
      nodeId,
      cause: err,
    });
  }

  let isTransient = false;
  if (err?.retryable === false) {
    isTransient = false;
  } else if (err?.retryable === true) {
    isTransient = true;
  } else if (status === 429 || (typeof status === "number" && status >= 500 && status <= 599)) {
    isTransient = true;
  } else if (TRANSIENT_ERROR_CODES.has(rawCode) || err?.name === "AbortError") {
    isTransient = true;
  }

  return new FlowExecutionError(message, {
    code: "FLOW_EXECUTION_ERROR",
    kind: isTransient ? "transient" : "permanent",
    statusCode: isTransient ? 502 : 422,
    nodeId,
    context: {
      ...(rawCode ? { upstreamCode: rawCode } : {}),
      ...(typeof status === "number" ? { upstreamStatus: status } : {}),
    },
    cause: err,
  });
}
