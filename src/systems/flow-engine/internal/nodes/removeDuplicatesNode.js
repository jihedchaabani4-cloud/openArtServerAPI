/**
 * Built-in Remove Duplicates Public Base Node (`core.remove_duplicates@1`, visibility: "public").
 *
 * Pure n8n-aligned Remove Duplicates node (current-input mode) under Rule R21
 * (imports ONLY `#shared` and `../errors.js`):
 *   - Runs once across the full incoming item batch (NOT `runPerItem`), preserving
 *     first-occurrence order.
 *   - Supports `compare`: `"allFields"` (default), `"allFieldsExcept"` (with `fieldsToExclude`),
 *     and `"selectedFields"` (with `fieldsToCompare`), accepting either arrays or n8n-style
 *     comma-separated strings.
 *   - Supports `options.disableDotNotation` and `options.removeOtherFields`.
 *   - Omits cross-execution DB persistence mode to preserve ADR-0022 DB-free Worker isolation.
 *   - Uses deterministic key-sorted deep canonicalization so `{ a: 1, b: 2 }` and `{ b: 2, a: 1 }`
 *     deduplicate identically, with prototype-key blocking and depth caps.
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

export const DEFAULT_REMOVE_DUPLICATES_TIMEOUT_MS = 5_000;
export const MAX_COMPARE_FIELDS = 50;
export const MAX_DEDUP_DOT_DEPTH = 10;
export const MAX_DEDUP_NESTING_DEPTH = 20;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HAS_OWN = Object.prototype.hasOwnProperty;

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

function normalizeFieldList(raw) {
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  if (Array.isArray(raw)) {
    return raw.map((s) => (typeof s === "string" ? s.trim() : s));
  }
  return raw;
}

function parseFieldPath(rawPath, { disableDotNotation, nodeId }) {
  if (disableDotNotation) {
    if (FORBIDDEN_KEYS.has(rawPath)) {
      throw new FlowValidationError(`Forbidden field key "${rawPath}" in core.remove_duplicates`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    return [rawPath];
  }

  const segments = rawPath.split(".");
  if (segments.length > MAX_DEDUP_DOT_DEPTH) {
    throw new FlowValidationError(
      `Field path "${rawPath}" exceeds maximum dot depth of ${MAX_DEDUP_DOT_DEPTH}`,
      { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
    );
  }
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new FlowValidationError(`Invalid empty segment in field path "${rawPath}"`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    if (FORBIDDEN_KEYS.has(seg)) {
      throw new FlowValidationError(`Forbidden field key "${seg}" in core.remove_duplicates`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
  }
  return segments;
}

function getValueAtPath(obj, segments) {
  let curr = obj;
  for (const seg of segments) {
    if (curr === null || curr === undefined || typeof curr !== "object") {
      return { found: false, value: undefined };
    }
    if (!HAS_OWN.call(curr, seg)) {
      return { found: false, value: undefined };
    }
    curr = curr[seg];
  }
  return { found: true, value: curr };
}

function setValueAtPath(target, segments, value) {
  let curr = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!HAS_OWN.call(curr, seg) || !isPlainObject(curr[seg])) {
      setOwnProp(curr, seg, {});
    }
    curr = curr[seg];
  }
  setOwnProp(curr, segments[segments.length - 1], value);
}

function deleteValueAtPath(target, segments) {
  let curr = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!curr || typeof curr !== "object" || !HAS_OWN.call(curr, seg)) {
      return;
    }
    curr = curr[seg];
  }
  if (curr && typeof curr === "object" && HAS_OWN.call(curr, segments[segments.length - 1])) {
    delete curr[segments[segments.length - 1]];
  }
}

function canonicalize(value, nodeId, depth = 0, stack = new Set()) {
  if (depth > MAX_DEDUP_NESTING_DEPTH) {
    throw new FlowValidationError(
      `Item value exceeds maximum nesting depth of ${MAX_DEDUP_NESTING_DEPTH} in core.remove_duplicates`,
      { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
    );
  }
  if (value === undefined) return '{"$t":"undef"}';
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (Number.isNaN(value)) return '{"$t":"NaN"}';
    if (!Number.isFinite(value)) return `{"$t":"${value > 0 ? "Inf" : "-Inf"}"}`;
    return String(Object.is(value, -0) ? 0 : value);
  }
  if (t === "string") return JSON.stringify(value);
  if (value instanceof Date) {
    return `{"$t":"Date","v":${JSON.stringify(Number.isNaN(value.getTime()) ? "Invalid" : value.toISOString())}}`;
  }
  if (t !== "object") return JSON.stringify(String(value));

  if (stack.has(value)) {
    return '{"$t":"Circular"}';
  }
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = value.map((el) => canonicalize(el, nodeId, depth + 1, stack));
      return `[${parts.join(",")}]`;
    }

    for (const ownKey of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEYS.has(ownKey)) {
        throw new FlowValidationError(
          `Forbidden prototype key "${ownKey}" in core.remove_duplicates item`,
          { code: "FLOW_NODE_PARAMS_INVALID", nodeId, context: { key: ownKey } }
        );
      }
    }

    const keys = Object.keys(value).sort();
    const pairs = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalize(value[k], nodeId, depth + 1, stack)}`
    );
    return `{${pairs.join(",")}}`;
  } finally {
    stack.delete(value);
  }
}

const FieldListSchema = z.preprocess(
  normalizeFieldList,
  z
    .array(z.string().trim().min(1, "Field name must not be empty"))
    .min(1, "At least one field must be specified")
    .max(MAX_COMPARE_FIELDS, `At most ${MAX_COMPARE_FIELDS} fields may be specified`)
);

const RemoveDuplicatesOptionsSchema = z
  .object({
    disableDotNotation: z.boolean().default(false),
    removeOtherFields: z.boolean().default(false),
  })
  .strict()
  .default({ disableDotNotation: false, removeOtherFields: false });

const RemoveDuplicatesParamsSchema = z
  .object({
    compare: z.enum(["allFields", "allFieldsExcept", "selectedFields"]).default("allFields"),
    fieldsToExclude: FieldListSchema.optional(),
    fieldsToCompare: FieldListSchema.optional(),
    options: RemoveDuplicatesOptionsSchema,
    timeoutMs: z.number().finite().positive().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.compare === "allFields") {
      if (data.fieldsToExclude !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["fieldsToExclude"],
          message: 'fieldsToExclude must not be provided when compare is "allFields"',
        });
      }
      if (data.fieldsToCompare !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["fieldsToCompare"],
          message: 'fieldsToCompare must not be provided when compare is "allFields"',
        });
      }
    } else if (data.compare === "allFieldsExcept") {
      if (!data.fieldsToExclude || data.fieldsToExclude.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["fieldsToExclude"],
          message: 'fieldsToExclude is required when compare is "allFieldsExcept"',
        });
      }
      if (data.fieldsToCompare !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["fieldsToCompare"],
          message: 'fieldsToCompare must not be provided when compare is "allFieldsExcept"',
        });
      }
    } else if (data.compare === "selectedFields") {
      if (!data.fieldsToCompare || data.fieldsToCompare.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["fieldsToCompare"],
          message: 'fieldsToCompare is required when compare is "selectedFields"',
        });
      }
      if (data.fieldsToExclude !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["fieldsToExclude"],
          message: 'fieldsToExclude must not be provided when compare is "selectedFields"',
        });
      }
    }
  });

export const removeDuplicatesNode = Object.freeze({
  defaultTimeoutMs: DEFAULT_REMOVE_DUPLICATES_TIMEOUT_MS,
  description: {
    name: "core.remove_duplicates",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Remove Duplicates",
    category: "core",
    summary:
      "Removes duplicate items within the current input batch by comparing all fields, selected fields, or all fields except excluded ones.",
    capabilities: ["core.remove_duplicates"],
    defaultTimeoutMs: DEFAULT_REMOVE_DUPLICATES_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Output" }],
    properties: [
      {
        key: "compare",
        type: "options",
        displayName: "Compare",
        default: "allFields",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "allFields", label: "All Fields" },
          { value: "allFieldsExcept", label: "All Fields Except" },
          { value: "selectedFields", label: "Selected Fields" },
        ],
      },
      {
        key: "fieldsToExclude",
        type: "json",
        displayName: "Fields To Exclude",
        required: false,
        supportsExpressions: true,
      },
      {
        key: "fieldsToCompare",
        type: "json",
        displayName: "Fields To Compare",
        required: false,
        supportsExpressions: true,
      },
      {
        key: "options",
        type: "json",
        displayName: "Options",
        required: false,
        supportsExpressions: false,
      },
    ],
  },
  paramsSchema: RemoveDuplicatesParamsSchema,

  async execute(ctx) {
    const incoming = ctx.getInputItems();
    if (incoming.length === 0) {
      return { kind: "branch", outputs: [[]] };
    }

    const { compare, fieldsToExclude, fieldsToCompare, options } = ctx.params;
    const disableDotNotation = options?.disableDotNotation === true;
    const removeOtherFields = options?.removeOtherFields === true;

    const compiledPaths =
      compare === "selectedFields"
        ? fieldsToCompare.map((p) => parseFieldPath(p, { disableDotNotation, nodeId: ctx.nodeId }))
        : compare === "allFieldsExcept"
          ? fieldsToExclude.map((p) => parseFieldPath(p, { disableDotNotation, nodeId: ctx.nodeId }))
          : [];

    const seen = new Set();
    const out = [];

    for (let itemIdx = 0; itemIdx < incoming.length; itemIdx += 1) {
      const item = incoming[itemIdx];
      const clonedJson = item?.json !== undefined ? structuredClone(item.json) : {};
      let compareTarget;

      if (compare === "allFields") {
        compareTarget = clonedJson;
      } else if (compare === "selectedFields") {
        const subset = {};
        for (const segs of compiledPaths) {
          const { found, value } = getValueAtPath(clonedJson, segs);
          if (found) {
            setValueAtPath(subset, segs, structuredClone(value));
          }
        }
        compareTarget = subset;
      } else {
        // allFieldsExcept
        const filtered = isPlainObject(clonedJson) ? structuredClone(clonedJson) : clonedJson;
        if (isPlainObject(filtered)) {
          for (const segs of compiledPaths) {
            deleteValueAtPath(filtered, segs);
          }
        }
        compareTarget = filtered;
      }

      const key = canonicalize(compareTarget, ctx.nodeId);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      const finalJson = removeOtherFields && compare !== "allFields" ? compareTarget : clonedJson;
      out.push({ json: finalJson, pairedItem: { item: itemIdx } });
    }

    return { kind: "output", outputs: [out] };
  },
});
