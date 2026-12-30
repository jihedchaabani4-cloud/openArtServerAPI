/**
 * Built-in Edit Fields (Set) Public Base Node (`core.set@1`, visibility: "public").
 *
 * Pure n8n v3.5-style Edit Fields (Set) node under Rule R21 (imports ONLY `#shared` and `../errors.js`):
 *   - Supports `mode: "manual"` (ordered `assignments[]` with optional type conversion + dot notation)
 *     and `mode: "raw"` (`jsonOutput` plain object or JSON string with recursive expression values).
 *   - Supports `includeOtherFields` (`false` default — drops unmapped incoming fields like n8n),
 *     plus `include: "all" | "selected" | "except"` with `includeFields` / `excludeFields`.
 *   - Supports `options.dotNotation` (`true` default) and `options.ignoreConversionErrors` (`false` default).
 *   - Strictly blocks prototype-pollution keys (`__proto__`, `constructor`, `prototype`) and deep nesting.
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

export const DEFAULT_SET_TIMEOUT_MS = 5_000;
export const MAX_SET_ASSIGNMENTS = 50;
export const MAX_SET_JSON_BYTES = 256 * 1024;
const MAX_DOT_DEPTH = 10;
const MAX_JSON_DEPTH = 20;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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
    throw new FlowValidationError(`Forbidden field key "${key}" in core.set`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
}

function sanitizeValueRecursive(value, nodeId, depth = 0) {
  if (depth > MAX_JSON_DEPTH) {
    throw new FlowValidationError(`core.set value exceeds maximum nesting depth (${MAX_JSON_DEPTH})`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValueRecursive(item, nodeId, depth + 1));
  }
  if (isPlainObject(value)) {
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      assertSafeKey(ownKey, nodeId);
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      assertSafeKey(k, nodeId);
      setOwnProp(out, k, sanitizeValueRecursive(v, nodeId, depth + 1));
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      assertSafeKey(ownKey, nodeId);
    }
    try {
      return structuredClone(value);
    } catch {
      throw new FlowValidationError("core.set value is not cloneable", {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
  }
  return value;
}

function parseAndSanitizeRawJsonOutput(rawOutput, nodeId = null) {
  let candidate = rawOutput;
  if (typeof candidate === "string") {
    const rawBytes = Buffer.byteLength(candidate, "utf8");
    if (rawBytes > MAX_SET_JSON_BYTES) {
      throw new FlowValidationError(
        `jsonOutput exceeds maximum size of ${MAX_SET_JSON_BYTES} UTF-8 bytes (got ${rawBytes})`,
        { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      throw new FlowValidationError("jsonOutput string must be valid JSON representing a plain object", {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    candidate = parsed;
  }
  if (!isPlainObject(candidate)) {
    throw new FlowValidationError('mode "raw" requires a jsonOutput plain object or JSON object string', {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
  // Strictly outside JSON.parse try/catch so prototype-key and depth errors are never masked
  return sanitizeValueRecursive(candidate, nodeId, 0);
}

function coerceAssignmentValue(value, type, { ignoreConversionErrors, fieldName, nodeId }) {
  if (!type) {
    return sanitizeValueRecursive(value, nodeId);
  }

  const fail = (reason) => {
    if (ignoreConversionErrors) {
      return sanitizeValueRecursive(value, nodeId);
    }
    throw new FlowValidationError(
      `Field "${fieldName}" could not be converted to ${type}: ${reason}`,
      { code: "FLOW_SET_TYPE_CONVERSION_FAILED", nodeId }
    );
  };

  switch (type) {
    case "string": {
      if (typeof value === "string") return value;
      if (value === null || value === undefined) return "";
      if (typeof value === "number" || typeof value === "boolean") return String(value);
      if (typeof value === "object") return JSON.stringify(value);
      return fail("unsupported value");
    }
    case "number": {
      if (typeof value === "number") {
        return Number.isFinite(value) ? value : fail("number must be finite");
      }
      if (typeof value === "string" && value.trim().length > 0) {
        const parsed = Number(value.trim());
        if (Number.isFinite(parsed)) return parsed;
      }
      return fail("expected a finite number or numeric string");
    }
    case "boolean": {
      if (typeof value === "boolean") return value;
      if (value === 1) return true;
      if (value === 0) return false;
      if (typeof value === "string") {
        const lower = value.trim().toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
      }
      return fail('expected a boolean, 0/1, or "true"/"false"');
    }
    case "object": {
      if (isPlainObject(value)) return sanitizeValueRecursive(value, nodeId);
      if (typeof value === "string") {
        const rawBytes = Buffer.byteLength(value, "utf8");
        if (rawBytes > MAX_SET_JSON_BYTES) {
          throw new FlowValidationError(
            `Field "${fieldName}" JSON string exceeds maximum size of ${MAX_SET_JSON_BYTES} UTF-8 bytes (got ${rawBytes})`,
            { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
          );
        }
        let parsed;
        try {
          parsed = JSON.parse(value);
        } catch {
          return fail("invalid JSON object string");
        }
        if (isPlainObject(parsed)) return sanitizeValueRecursive(parsed, nodeId);
      }
      return fail("expected a plain object or JSON object string");
    }
    case "array": {
      if (Array.isArray(value)) return sanitizeValueRecursive(value, nodeId);
      if (typeof value === "string") {
        const rawBytes = Buffer.byteLength(value, "utf8");
        if (rawBytes > MAX_SET_JSON_BYTES) {
          throw new FlowValidationError(
            `Field "${fieldName}" JSON string exceeds maximum size of ${MAX_SET_JSON_BYTES} UTF-8 bytes (got ${rawBytes})`,
            { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
          );
        }
        let parsed;
        try {
          parsed = JSON.parse(value);
        } catch {
          return fail("invalid JSON array string");
        }
        if (Array.isArray(parsed)) return sanitizeValueRecursive(parsed, nodeId);
      }
      return fail("expected an array or JSON array string");
    }
    default:
      return fail(`unsupported type "${type}"`);
  }
}

function setFieldValue(target, rawName, value, { dotNotation, nodeId }) {
  if (!dotNotation) {
    assertSafeKey(rawName, nodeId);
    setOwnProp(target, rawName, value);
    return;
  }

  const segments = rawName.split(".");
  if (segments.length > MAX_DOT_DEPTH) {
    throw new FlowValidationError(
      `Field path "${rawName}" exceeds maximum dot-notation depth (${MAX_DOT_DEPTH})`,
      { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
    );
  }
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new FlowValidationError(`Invalid dot-notation field path "${rawName}"`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    assertSafeKey(seg, nodeId);
  }

  let cursor = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    const existing = Object.prototype.hasOwnProperty.call(cursor, seg) ? cursor[seg] : undefined;
    if (isPlainObject(existing)) {
      cursor = existing;
    } else {
      const next = {};
      setOwnProp(cursor, seg, next);
      cursor = next;
    }
  }
  setOwnProp(cursor, segments[segments.length - 1], value);
}

function buildBaseObject(incomingJson, { includeOtherFields, include, includeFields, excludeFields, nodeId }) {
  if (!includeOtherFields || !isPlainObject(incomingJson)) {
    return {};
  }

  const selectedSet = include === "selected" ? new Set(includeFields || []) : null;
  const excludedSet = include === "except" ? new Set(excludeFields || []) : null;
  const base = {};

  for (const [k, v] of Object.entries(incomingJson)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (selectedSet && !selectedSet.has(k)) continue;
    if (excludedSet && excludedSet.has(k)) continue;
    setOwnProp(base, k, sanitizeValueRecursive(v, nodeId));
  }

  return base;
}

const AssignmentSchema = z
  .object({
    name: z.string().trim().min(1, "Assignment field name must be non-empty").max(128),
    value: z.unknown(),
    type: z.enum(["string", "number", "boolean", "object", "array"]).optional(),
  })
  .strict();

const SetOptionsSchema = z
  .object({
    dotNotation: z.boolean().default(true),
    ignoreConversionErrors: z.boolean().default(false),
  })
  .strict()
  .default({ dotNotation: true, ignoreConversionErrors: false });

// Preserve raw plain objects (including own `__proto__` keys) rather than letting `z.record` strip them silently
const PlainObjectSchema = z.custom((value) => isPlainObject(value), {
  message: "jsonOutput must be a plain JSON object or JSON string",
});

export const setNode = {
  defaultTimeoutMs: DEFAULT_SET_TIMEOUT_MS,
  runPerItem: true,

  description: {
    name: "core.set",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Edit Fields (Set)",
    category: "core",
    summary:
      "Creates, modifies, or shapes output JSON fields using Manual Mapping assignments or a Raw JSON object (n8n Edit Fields / Set).",
    capabilities: ["core.set"],
    defaultTimeoutMs: DEFAULT_SET_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Output" }],
    properties: [
      {
        key: "mode",
        displayName: "Mode",
        type: "options",
        default: "manual",
        options: [
          { value: "manual", label: "Manual Mapping" },
          { value: "raw", label: "JSON (Raw)" },
        ],
        required: false,
      },
      {
        key: "assignments",
        displayName: "Fields to Set",
        type: "json",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "jsonOutput",
        displayName: "JSON Output",
        type: "json",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "includeOtherFields",
        displayName: "Include Other Input Fields",
        type: "boolean",
        default: false,
        required: false,
      },
      {
        key: "include",
        displayName: "Input Fields to Include",
        type: "options",
        default: "all",
        options: [
          { value: "all", label: "All" },
          { value: "selected", label: "Selected" },
          { value: "except", label: "All Except" },
        ],
        required: false,
      },
      {
        key: "includeFields",
        displayName: "Fields to Include",
        type: "json",
        required: false,
      },
      {
        key: "excludeFields",
        displayName: "Fields to Exclude",
        type: "json",
        required: false,
      },
      {
        key: "options",
        displayName: "Options",
        type: "json",
        required: false,
      },
    ],
  },

  paramsSchema: z
    .object({
      mode: z.enum(["manual", "raw"]).default("manual"),
      assignments: z
        .array(AssignmentSchema)
        .max(MAX_SET_ASSIGNMENTS, `assignments must contain at most ${MAX_SET_ASSIGNMENTS} entries`)
        .optional(),
      jsonOutput: z.union([PlainObjectSchema, z.string()]).optional(),
      includeOtherFields: z.boolean().default(false),
      include: z.enum(["all", "selected", "except"]).default("all"),
      includeFields: z.array(z.string().trim().min(1).max(128)).max(MAX_SET_ASSIGNMENTS).optional(),
      excludeFields: z.array(z.string().trim().min(1).max(128)).max(MAX_SET_ASSIGNMENTS).optional(),
      options: SetOptionsSchema,
      timeoutMs: z.number().positive().optional(),
    })
    .strict()
    .superRefine((val, ctx) => {
      if (val.mode === "manual") {
        if (!Array.isArray(val.assignments) || val.assignments.length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["assignments"],
            message: 'mode "manual" requires a non-empty assignments array',
          });
        }
      } else if (val.mode === "raw") {
        if (val.jsonOutput === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["jsonOutput"],
            message: 'mode "raw" requires a jsonOutput plain object or JSON object string',
          });
        } else {
          try {
            parseAndSanitizeRawJsonOutput(val.jsonOutput, null);
          } catch (err) {
            if (err instanceof FlowValidationError) {
              ctx.addIssue({
                code: "custom",
                path: ["jsonOutput"],
                message: err.message,
              });
            } else {
              throw err;
            }
          }
        }
      }

      if (val.includeOtherFields) {
        if (val.include === "selected" && (!Array.isArray(val.includeFields) || val.includeFields.length === 0)) {
          ctx.addIssue({
            code: "custom",
            path: ["includeFields"],
            message: 'include "selected" requires a non-empty includeFields array',
          });
        }
        if (val.include === "except" && (!Array.isArray(val.excludeFields) || val.excludeFields.length === 0)) {
          ctx.addIssue({
            code: "custom",
            path: ["excludeFields"],
            message: 'include "except" requires a non-empty excludeFields array',
          });
        }
      }
    }),

  async execute(ctx) {
    const {
      mode,
      assignments,
      jsonOutput,
      includeOtherFields,
      include,
      includeFields,
      excludeFields,
      options,
    } = ctx.params;

    const incoming = ctx.getInputItems();
    const incomingJson = incoming[0]?.json;
    const output = buildBaseObject(incomingJson, {
      includeOtherFields,
      include,
      includeFields,
      excludeFields,
      nodeId: ctx.nodeId,
    });

    if (mode === "manual") {
      for (const entry of assignments) {
        const coerced = coerceAssignmentValue(entry.value, entry.type, {
          ignoreConversionErrors: options.ignoreConversionErrors,
          fieldName: entry.name,
          nodeId: ctx.nodeId,
        });
        setFieldValue(output, entry.name, coerced, {
          dotNotation: options.dotNotation,
          nodeId: ctx.nodeId,
        });
      }
    } else {
      const sanitized = parseAndSanitizeRawJsonOutput(jsonOutput, ctx.nodeId);
      for (const [k, v] of Object.entries(sanitized)) {
        setOwnProp(output, k, v);
      }
    }

    return {
      kind: "output",
      outputs: [[{ json: output }]],
    };
  },
};

export default setNode;
