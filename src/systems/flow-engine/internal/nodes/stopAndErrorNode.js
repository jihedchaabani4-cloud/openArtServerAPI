/**
 * Built-in Stop and Error Public Base Node (`core.stop_and_error@1`, visibility: "public").
 *
 * Pure n8n-style Stop and Error terminal node under Rule R21 (imports ONLY `#shared` and `../errors.js`):
 *   - Supports `errorType: "errorMessage"` (default) and `errorType: "errorObject"`.
 *   - `errorMessage` requires a non-empty trimmed string (<= 2048 chars).
 *   - `errorObject` accepts a plain JSON object or a JSON string parsing to a plain JSON object
 *     (<= 4096 UTF-8 bytes, max nesting depth 20, strictly blocking `__proto__`, `constructor`,
 *     and `prototype` at every nesting level).
 *   - Extracts the primary message in `errorObject` mode using n8n StopAndError precedence:
 *     non-empty trimmed `message` -> `description` -> `error` -> `JSON.stringify(sanitizedObj)`,
 *     cleanly truncated to <= 2048 chars.
 *   - Always terminates flow execution with a permanent `FlowExecutionError`
 *     (`code: "FLOW_STOPPED_WITH_ERROR"`, `kind: "permanent"`, `statusCode: 422`).
 */
import { z } from "#shared";
import { FlowExecutionError, FlowValidationError } from "../errors.js";

export const DEFAULT_STOP_AND_ERROR_TIMEOUT_MS = 5_000;
export const MAX_STOP_ERROR_MESSAGE_LENGTH = 2_048;
export const MAX_STOP_ERROR_OBJECT_BYTES = 4_096;
export const MAX_STOP_ERROR_OBJECT_DEPTH = 20;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MESSAGE_PRECEDENCE_KEYS = ["message", "description", "error"];

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwnProp(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function assertSafeKey(key, nodeId) {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new FlowValidationError(`Forbidden key "${key}" in core.stop_and_error errorObject`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
}

function sanitizeJsonValue(value, nodeId, depth = 0) {
  if (depth > MAX_STOP_ERROR_OBJECT_DEPTH) {
    throw new FlowValidationError(
      `errorObject exceeds maximum nesting depth (${MAX_STOP_ERROR_OBJECT_DEPTH})`,
      {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      }
    );
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, nodeId, depth + 1));
  }

  if (value !== null && typeof value === "object") {
    if (!isPlainObject(value)) {
      throw new FlowValidationError("errorObject must contain only plain JSON values", {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      assertSafeKey(ownKey, nodeId);
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      assertSafeKey(k, nodeId);
      setOwnProp(out, k, sanitizeJsonValue(v, nodeId, depth + 1));
    }
    return out;
  }

  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    throw new FlowValidationError("errorObject must contain only JSON-serializable values", {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }

  return value;
}

function validateAndSanitizeErrorObject(rawValue, nodeId = null) {
  let candidate = rawValue;

  if (typeof candidate === "string") {
    const rawBytes = Buffer.byteLength(candidate, "utf8");
    if (rawBytes > MAX_STOP_ERROR_OBJECT_BYTES) {
      throw new FlowValidationError(
        `errorObject exceeds maximum size of ${MAX_STOP_ERROR_OBJECT_BYTES} UTF-8 bytes (got ${rawBytes})`,
        {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
        }
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      throw new FlowValidationError("errorObject string must be valid JSON representing a plain object", {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }

    candidate = parsed;
  }

  if (!isPlainObject(candidate)) {
    throw new FlowValidationError("errorObject must be a plain JSON object", {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }

  // Strictly outside JSON.parse try/catch so prototype-key and depth errors are never masked
  const sanitized = sanitizeJsonValue(candidate, nodeId, 0);

  let serialized;
  try {
    serialized = JSON.stringify(sanitized);
  } catch {
    throw new FlowValidationError("errorObject must be JSON-serializable", {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }

  if (typeof serialized !== "string") {
    throw new FlowValidationError("errorObject must be JSON-serializable", {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }

  const serializedBytes = Buffer.byteLength(serialized, "utf8");
  if (serializedBytes > MAX_STOP_ERROR_OBJECT_BYTES) {
    throw new FlowValidationError(
      `errorObject exceeds maximum size of ${MAX_STOP_ERROR_OBJECT_BYTES} UTF-8 bytes (got ${serializedBytes})`,
      {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      }
    );
  }

  return { sanitized, serialized };
}

function truncateMessage(message, maxLength = MAX_STOP_ERROR_MESSAGE_LENGTH) {
  if (message.length <= maxLength) {
    return message;
  }
  const ellipsis = "...";
  let sliceEnd = maxLength - ellipsis.length;
  // Avoid splitting a UTF-16 surrogate pair
  const lastCode = message.charCodeAt(sliceEnd - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    sliceEnd -= 1;
  }
  return `${message.slice(0, sliceEnd)}${ellipsis}`;
}

function extractErrorObjectMessage(sanitizedObj, serializedObj) {
  for (const key of MESSAGE_PRECEDENCE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(sanitizedObj, key)) {
      const value = sanitizedObj[key];
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.length > 0) {
          return truncateMessage(trimmed, MAX_STOP_ERROR_MESSAGE_LENGTH);
        }
      }
    }
  }
  return truncateMessage(serializedObj, MAX_STOP_ERROR_MESSAGE_LENGTH);
}

// Preserve raw plain objects (including own `__proto__` keys) rather than letting `z.record` strip them silently
const PlainObjectSchema = z.custom((value) => isPlainObject(value), {
  message: "errorObject must be a plain JSON object or JSON string",
});

export const stopAndErrorNode = {
  defaultTimeoutMs: DEFAULT_STOP_AND_ERROR_TIMEOUT_MS,

  description: {
    name: "core.stop_and_error",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Stop and Error",
    category: "core",
    summary:
      "Immediately stops flow execution with a permanent error message or structured JSON error object (n8n Stop and Error).",
    capabilities: ["core.stop_and_error"],
    defaultTimeoutMs: DEFAULT_STOP_AND_ERROR_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [],
    properties: [
      {
        key: "errorType",
        displayName: "Error Type",
        type: "options",
        default: "errorMessage",
        options: [
          { value: "errorMessage", label: "Error Message" },
          { value: "errorObject", label: "Error Object" },
        ],
        required: false,
      },
      {
        key: "errorMessage",
        displayName: "Error Message",
        type: "string",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "errorObject",
        displayName: "Error Object",
        type: "json",
        supportsExpressions: true,
        required: false,
      },
    ],
  },

  paramsSchema: z
    .object({
      errorType: z.enum(["errorMessage", "errorObject"]).default("errorMessage"),
      errorMessage: z.string().optional(),
      errorObject: z.union([PlainObjectSchema, z.string()]).optional(),
      timeoutMs: z.number().positive().optional(),
    })
    .strict()
    .superRefine((val, ctx) => {
      if (val.errorType === "errorMessage") {
        if (typeof val.errorMessage !== "string" || val.errorMessage.trim().length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["errorMessage"],
            message: 'errorType "errorMessage" requires a non-empty errorMessage',
          });
          return;
        }
        if (val.errorMessage.trim().length > MAX_STOP_ERROR_MESSAGE_LENGTH) {
          ctx.addIssue({
            code: "custom",
            path: ["errorMessage"],
            message: `errorMessage must not exceed ${MAX_STOP_ERROR_MESSAGE_LENGTH} characters`,
          });
        }
        return;
      }

      if (val.errorType === "errorObject") {
        if (val.errorObject === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["errorObject"],
            message: 'errorType "errorObject" requires errorObject',
          });
          return;
        }
        try {
          validateAndSanitizeErrorObject(val.errorObject, null);
        } catch (err) {
          if (err instanceof FlowValidationError) {
            ctx.addIssue({
              code: "custom",
              path: ["errorObject"],
              message: err.message,
            });
            return;
          }
          throw err;
        }
      }
    }),

  async execute(ctx) {
    const { errorType, errorMessage, errorObject } = ctx.params;

    if (errorType === "errorMessage") {
      const trimmed = typeof errorMessage === "string" ? errorMessage.trim() : "";
      if (trimmed.length === 0) {
        throw new FlowValidationError('errorType "errorMessage" requires a non-empty errorMessage', {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId: ctx.nodeId,
        });
      }
      if (trimmed.length > MAX_STOP_ERROR_MESSAGE_LENGTH) {
        throw new FlowValidationError(
          `errorMessage must not exceed ${MAX_STOP_ERROR_MESSAGE_LENGTH} characters`,
          {
            code: "FLOW_NODE_PARAMS_INVALID",
            nodeId: ctx.nodeId,
          }
        );
      }

      throw new FlowExecutionError(trimmed, {
        code: "FLOW_STOPPED_WITH_ERROR",
        kind: "permanent",
        statusCode: 422,
        nodeId: ctx.nodeId,
      });
    }

    const { sanitized, serialized } = validateAndSanitizeErrorObject(errorObject, ctx.nodeId);
    const message = extractErrorObjectMessage(sanitized, serialized);

    throw new FlowExecutionError(message, {
      code: "FLOW_STOPPED_WITH_ERROR",
      kind: "permanent",
      statusCode: 422,
      nodeId: ctx.nodeId,
    });
  },
};

export default stopAndErrorNode;
