/**
 * Pure Sub-workflow Input Contract Schema, Validator & Extractor (Rule R21 compliant).
 *
 * Aligns with n8n's `Execute Sub-workflow Trigger` ("When Executed by Another Workflow"):
 *   - `inputSource: "passthrough"` ("Accept all data" — default)
 *   - `inputSource: "workflowInputs"` ("Define using fields below": name, type, required, default, description)
 *   - `inputSource: "jsonExample"` ("Define using JSON example": infers top-level field names & types)
 */
import { z } from "#shared";
import { FORBIDDEN_PROTOTYPE_KEYS } from "./flowSchema.js";
import { FlowValidationError } from "../errors.js";

export const SUBFLOW_TRIGGER_NODE_TYPE = "core.subflow_trigger";
export const SUBFLOW_INPUT_SOURCES = Object.freeze([
  "passthrough",
  "workflowInputs",
  "jsonExample",
]);
export const SUBFLOW_INPUT_TYPES = Object.freeze([
  "any",
  "string",
  "number",
  "boolean",
  "array",
  "object",
]);
export const MAX_SUBFLOW_INPUT_FIELDS = 50;
export const MAX_FIELD_NAME_LENGTH = 64;
export const MAX_FIELD_DESCRIPTION_LENGTH = 300;
export const MAX_JSON_EXAMPLE_BYTES = 32 * 1024;
export const MAX_SUBFLOW_CONTRACT_DEPTH = 6;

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

function checkForbiddenKeysOrDepth(value, depth = 0, seen = new Set()) {
  if (depth > MAX_SUBFLOW_CONTRACT_DEPTH) {
    return `exceeds maximum nesting depth of ${MAX_SUBFLOW_CONTRACT_DEPTH}`;
  }
  if (value === null || typeof value !== "object") {
    return null;
  }
  if (seen.has(value)) {
    return "contains a circular reference";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        const err = checkForbiddenKeysOrDepth(item, depth + 1, seen);
        if (err) return err;
      }
      return null;
    }
    if (!isPlainObject(value)) {
      return "must contain only plain JSON objects and primitives";
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
        return `contains forbidden prototype key "${key}"`;
      }
      const err = checkForbiddenKeysOrDepth(value[key], depth + 1, seen);
      if (err) return err;
    }
    return null;
  } finally {
    seen.delete(value);
  }
}

export function matchesSubflowFieldType(value, type) {
  switch (type) {
    case "any":
      return value !== undefined;
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}

export function inferSubflowFieldType(value) {
  if (typeof value === "string") return "string";
  if (typeof value === "number" && Number.isFinite(value)) return "number";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value)) return "array";
  if (isPlainObject(value)) return "object";
  return "any";
}

function parseJsonExampleObject(raw) {
  let candidate = raw;
  if (typeof raw === "string") {
    const byteLen = Buffer.byteLength(raw, "utf8");
    if (byteLen > MAX_JSON_EXAMPLE_BYTES) {
      return {
        ok: false,
        message: `jsonExample exceeds maximum size of ${MAX_JSON_EXAMPLE_BYTES} UTF-8 bytes`,
      };
    }
    try {
      candidate = JSON.parse(raw);
    } catch {
      return { ok: false, message: "jsonExample must be valid JSON representing a plain object" };
    }
  } else if (isPlainObject(raw)) {
    let serialized;
    try {
      serialized = JSON.stringify(raw);
    } catch {
      return { ok: false, message: "jsonExample must be JSON-serializable" };
    }
    if (typeof serialized === "string" && Buffer.byteLength(serialized, "utf8") > MAX_JSON_EXAMPLE_BYTES) {
      return {
        ok: false,
        message: `jsonExample exceeds maximum size of ${MAX_JSON_EXAMPLE_BYTES} UTF-8 bytes`,
      };
    }
  }

  if (!isPlainObject(candidate)) {
    return { ok: false, message: "jsonExample must be a plain JSON object" };
  }

  const safetyErr = checkForbiddenKeysOrDepth(candidate);
  if (safetyErr) {
    return { ok: false, message: `jsonExample ${safetyErr}` };
  }

  const keys = Object.getOwnPropertyNames(candidate);
  if (keys.length === 0) {
    return { ok: false, message: "jsonExample must define at least one input field" };
  }
  if (keys.length > MAX_SUBFLOW_INPUT_FIELDS) {
    return {
      ok: false,
      message: `jsonExample cannot define more than ${MAX_SUBFLOW_INPUT_FIELDS} top-level fields`,
    };
  }

  for (const key of keys) {
    if (key.trim().length === 0 || key.length > MAX_FIELD_NAME_LENGTH) {
      return {
        ok: false,
        message: `jsonExample field name "${key}" must be 1..${MAX_FIELD_NAME_LENGTH} non-blank characters`,
      };
    }
  }

  return { ok: true, value: candidate };
}

const SubflowInputFieldSchema = z
  .object({
    name: z
      .string()
      .min(1, "Field name must be a non-empty string")
      .max(MAX_FIELD_NAME_LENGTH, `Field name must not exceed ${MAX_FIELD_NAME_LENGTH} characters`)
      .refine((v) => v.trim().length > 0, "Field name must not be blank")
      .refine((v) => v.trim() === v, "Field name must not have leading or trailing whitespace")
      .refine((v) => !FORBIDDEN_PROTOTYPE_KEYS.has(v), "Field name must not use a forbidden prototype key"),
    type: z.enum(SUBFLOW_INPUT_TYPES).default("string"),
    required: z.boolean().optional(),
    default: z.unknown().optional(),
    description: z.string().max(MAX_FIELD_DESCRIPTION_LENGTH).optional(),
  })
  .strict()
  .superRefine((field, ctx) => {
    if (field.default !== undefined) {
      const safetyErr = checkForbiddenKeysOrDepth(field.default);
      if (safetyErr) {
        ctx.addIssue({
          code: "custom",
          path: ["default"],
          message: `default for field "${field.name}" ${safetyErr}`,
        });
        return;
      }
      if (!matchesSubflowFieldType(field.default, field.type)) {
        ctx.addIssue({
          code: "custom",
          path: ["default"],
          message: `default value for field "${field.name}" does not match declared type "${field.type}"`,
        });
      }
    }
  });

export const SubflowTriggerParamsSchema = z
  .object({
    inputSource: z.enum(SUBFLOW_INPUT_SOURCES).default("passthrough"),
    workflowInputs: z
      .array(SubflowInputFieldSchema)
      .min(1, "workflowInputs must define at least one field")
      .max(MAX_SUBFLOW_INPUT_FIELDS, `workflowInputs must not exceed ${MAX_SUBFLOW_INPUT_FIELDS} fields`)
      .optional(),
    jsonExample: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.inputSource === "passthrough") {
      if (data.workflowInputs !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["workflowInputs"],
          message: 'workflowInputs is only allowed when inputSource is "workflowInputs"',
        });
      }
      if (data.jsonExample !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["jsonExample"],
          message: 'jsonExample is only allowed when inputSource is "jsonExample"',
        });
      }
      return;
    }

    if (data.inputSource === "workflowInputs") {
      if (!Array.isArray(data.workflowInputs) || data.workflowInputs.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["workflowInputs"],
          message: 'workflowInputs must be a non-empty array when inputSource is "workflowInputs"',
        });
        return;
      }
      if (data.jsonExample !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["jsonExample"],
          message: 'jsonExample is not allowed when inputSource is "workflowInputs"',
        });
      }
      const seenNames = new Set();
      for (let i = 0; i < data.workflowInputs.length; i += 1) {
        const name = data.workflowInputs[i].name;
        if (seenNames.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: ["workflowInputs", i, "name"],
            message: `Duplicate subflow input field name "${name}"`,
          });
        }
        seenNames.add(name);
      }
      return;
    }

    if (data.inputSource === "jsonExample") {
      if (data.workflowInputs !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["workflowInputs"],
          message: 'workflowInputs is not allowed when inputSource is "jsonExample"',
        });
      }
      if (data.jsonExample === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["jsonExample"],
          message: 'jsonExample is required when inputSource is "jsonExample"',
        });
        return;
      }
      const parsed = parseJsonExampleObject(data.jsonExample);
      if (!parsed.ok) {
        ctx.addIssue({
          code: "custom",
          path: ["jsonExample"],
          message: parsed.message,
        });
      }
    }
  });

export function resolveTriggerFieldSpecs(parsedParams) {
  if (!parsedParams || parsedParams.inputSource === "passthrough") {
    return [];
  }

  if (parsedParams.inputSource === "workflowInputs") {
    return (parsedParams.workflowInputs || []).map((field) => {
      const hasDefault = field.default !== undefined;
      const required = field.required !== undefined ? field.required : !hasDefault;
      return {
        name: field.name,
        type: field.type,
        required,
        hasDefault,
        defaultValue: hasDefault ? structuredClone(field.default) : undefined,
        ...(field.description ? { description: field.description } : {}),
      };
    });
  }

  if (parsedParams.inputSource === "jsonExample") {
    const parsed = parseJsonExampleObject(parsedParams.jsonExample);
    if (!parsed.ok) {
      return [];
    }
    return Object.getOwnPropertyNames(parsed.value).map((name) => {
      const sample = parsed.value[name];
      const type = inferSubflowFieldType(sample);
      return {
        name,
        type,
        required: sample !== null,
        hasDefault: false,
        defaultValue: undefined,
      };
    });
  }

  return [];
}

/**
 * Validates and projects one incoming item against a `core.subflow_trigger@1` contract.
 * Throws `FlowValidationError` (`code: "FLOW_SUBFLOW_INPUT_INVALID"`) on missing required
 * fields or type mismatches.
 */
export function validateAndProjectSubflowItem(rawItem, parsedParams, { nodeId = null, itemIndex = 0 } = {}) {
  const rawJson = rawItem?.json;

  if (parsedParams.inputSource === "passthrough") {
    return {
      json: rawJson !== undefined ? structuredClone(rawJson) : {},
    };
  }

  if (!isPlainObject(rawJson)) {
    throw new FlowValidationError("Subflow input item must be a plain JSON object", {
      code: "FLOW_SUBFLOW_INPUT_INVALID",
      nodeId,
      context: { itemIndex },
    });
  }

  const fieldSpecs = resolveTriggerFieldSpecs(parsedParams);
  const projected = {};

  for (const field of fieldSpecs) {
    const hasOwn = Object.prototype.hasOwnProperty.call(rawJson, field.name);
    const incomingVal = hasOwn ? rawJson[field.name] : undefined;

    if (incomingVal === undefined) {
      if (field.hasDefault) {
        setOwnProp(projected, field.name, structuredClone(field.defaultValue));
        continue;
      }
      if (field.required) {
        throw new FlowValidationError(`Subflow input "${field.name}" is required`, {
          code: "FLOW_SUBFLOW_INPUT_INVALID",
          nodeId,
          context: { field: field.name, expectedType: field.type, itemIndex },
        });
      }
      continue;
    }

    if (!matchesSubflowFieldType(incomingVal, field.type)) {
      throw new FlowValidationError(
        `Subflow input "${field.name}" expected type "${field.type}"`,
        {
          code: "FLOW_SUBFLOW_INPUT_INVALID",
          nodeId,
          context: { field: field.name, expectedType: field.type, itemIndex },
        }
      );
    }

    setOwnProp(projected, field.name, structuredClone(incomingVal));
  }

  return { json: projected };
}

/**
 * Pure extractor returning the public sub-workflow input contract for a FlowDocument.
 * Surfaces `{ mode, fields }` on saved flows so callers and UI builders can inspect
 * required/typed inputs without duplicating schema parsing logic.
 */
export function extractSubflowInputContract(flowDoc) {
  const nodes = Array.isArray(flowDoc?.nodes) ? flowDoc.nodes : [];
  const triggerNode = nodes.find(
    (n) => n && n.type === SUBFLOW_TRIGGER_NODE_TYPE && n.disabled !== true
  );
  if (!triggerNode) {
    return { mode: "passthrough", fields: [] };
  }

  const parsed = SubflowTriggerParamsSchema.safeParse(triggerNode.params ?? {});
  if (!parsed.success) {
    return { mode: "passthrough", fields: [] };
  }

  const specs = resolveTriggerFieldSpecs(parsed.data);
  return {
    mode: parsed.data.inputSource,
    fields: specs.map((spec) => ({
      name: spec.name,
      type: spec.type,
      required: spec.required,
      ...(spec.hasDefault ? { default: structuredClone(spec.defaultValue) } : {}),
      ...(spec.description ? { description: spec.description } : {}),
    })),
  };
}
