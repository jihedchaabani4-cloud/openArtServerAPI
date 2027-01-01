/**
 * Built-in Split Out Public Base Node (`core.split_out@1`, visibility: "public").
 *
 * Pure n8n v1.1-style Split Out node under Rule R21 (imports ONLY `#shared` and `../errors.js`):
 *   - Runs once across the full incoming item batch (NOT `runPerItem`) so multiple incoming items
 *     flatten cleanly into a single output item stream.
 *   - Extracts the array at `fieldToSplitOut` (supporting dot notation unless `options.disableDotNotation`
 *     is `true`) and emits one item per array element.
 *   - Supports `include`: `"noOtherFields"` (default), `"allOtherFields"`, or `"selectedOtherFields"`
 *     (with `fieldsToInclude[]`), plus `options.destinationFieldName`.
 *   - Enforces `MAX_SPLIT_OUT_ITEMS = 1_000`, `MAX_SPLIT_OUT_DOT_DEPTH = 10`,
 *     `MAX_SPLIT_OUT_NESTING_DEPTH = 20`, deep `Object.getOwnPropertyNames` prototype-key blocking
 *     (`__proto__`, `constructor`, `prototype`), and `Date`/non-plain object preservation.
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

export const DEFAULT_SPLIT_OUT_TIMEOUT_MS = 5_000;
export const MAX_SPLIT_OUT_ITEMS = 1_000;
export const MAX_SPLIT_OUT_FIELDS_TO_INCLUDE = 50;
export const MAX_SPLIT_OUT_DOT_DEPTH = 10;
export const MAX_SPLIT_OUT_NESTING_DEPTH = 20;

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
    throw new FlowValidationError(`Forbidden field key "${key}" in core.split_out`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
}

function parseFieldPath(rawPath, { disableDotNotation, nodeId, label }) {
  if (disableDotNotation) {
    if (FORBIDDEN_KEYS.has(rawPath)) {
      throw new FlowValidationError(`Forbidden field key "${rawPath}" in core.split_out ${label}`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    return [rawPath];
  }

  const segments = rawPath.split(".");
  if (segments.length > MAX_SPLIT_OUT_DOT_DEPTH) {
    throw new FlowValidationError(
      `Field path "${rawPath}" exceeds maximum dot-notation depth (${MAX_SPLIT_OUT_DOT_DEPTH})`,
      { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
    );
  }
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new FlowValidationError(`Invalid dot-notation field path "${rawPath}" in core.split_out ${label}`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    assertSafeKey(seg, nodeId);
  }
  return segments;
}

function sanitizeValueRecursive(value, nodeId, depth = 0) {
  if (depth > MAX_SPLIT_OUT_NESTING_DEPTH) {
    throw new FlowValidationError(
      `core.split_out value exceeds maximum nesting depth (${MAX_SPLIT_OUT_NESTING_DEPTH})`,
      { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
    );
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
      throw new FlowValidationError("core.split_out value is not cloneable", {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
  }
  return value;
}

function sanitizeParentWithoutPath(obj, skipSegments, nodeId, depth = 0) {
  if (depth > MAX_SPLIT_OUT_NESTING_DEPTH) {
    throw new FlowValidationError(
      `core.split_out value exceeds maximum nesting depth (${MAX_SPLIT_OUT_NESTING_DEPTH})`,
      { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
    );
  }
  if (!isPlainObject(obj)) return {};

  for (const ownKey of Object.getOwnPropertyNames(obj)) {
    assertSafeKey(ownKey, nodeId);
  }

  const out = {};
  const matchKey = skipSegments[depth];
  const isSkipLeaf = depth === skipSegments.length - 1;

  for (const [k, v] of Object.entries(obj)) {
    assertSafeKey(k, nodeId);
    if (k === matchKey) {
      if (isSkipLeaf) {
        continue;
      }
      if (isPlainObject(v)) {
        setOwnProp(out, k, sanitizeParentWithoutPath(v, skipSegments, nodeId, depth + 1));
        continue;
      }
    }
    setOwnProp(out, k, sanitizeValueRecursive(v, nodeId, depth + 1));
  }
  return out;
}

function getByPath(obj, segments) {
  if (!isPlainObject(obj)) return undefined;
  let cursor = obj;
  for (const seg of segments) {
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) {
      return undefined;
    }
    cursor = cursor[seg];
  }
  return cursor;
}

function setByPath(target, segments, value) {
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

const SplitOutOptionsSchema = z
  .object({
    disableDotNotation: z.boolean().default(false),
    destinationFieldName: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .default({ disableDotNotation: false });

export const splitOutNode = {
  defaultTimeoutMs: DEFAULT_SPLIT_OUT_TIMEOUT_MS,

  description: {
    name: "core.split_out",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Split Out",
    category: "core",
    summary:
      "Separates an array field on each incoming item into individual output items, optionally keeping all or selected parent fields (n8n Split Out v1.1).",
    capabilities: ["core.split_out"],
    defaultTimeoutMs: DEFAULT_SPLIT_OUT_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Output" }],
    properties: [
      {
        key: "fieldToSplitOut",
        displayName: "Field to Split Out",
        type: "string",
        supportsExpressions: true,
        required: true,
      },
      {
        key: "include",
        displayName: "Include",
        type: "options",
        default: "noOtherFields",
        options: [
          { value: "noOtherFields", label: "No Other Fields" },
          { value: "allOtherFields", label: "All Other Fields" },
          { value: "selectedOtherFields", label: "Selected Other Fields" },
        ],
        required: false,
      },
      {
        key: "fieldsToInclude",
        displayName: "Fields to Include",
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
      fieldToSplitOut: z.string().trim().min(1, "fieldToSplitOut must be non-empty").max(128),
      include: z.enum(["noOtherFields", "allOtherFields", "selectedOtherFields"]).default("noOtherFields"),
      fieldsToInclude: z
        .array(z.string().trim().min(1).max(128))
        .min(1)
        .max(MAX_SPLIT_OUT_FIELDS_TO_INCLUDE)
        .optional(),
      options: SplitOutOptionsSchema,
      timeoutMs: z.number().positive().optional(),
    })
    .strict()
    .superRefine((val, ctx) => {
      const disableDotNotation = val.options.disableDotNotation;

      try {
        parseFieldPath(val.fieldToSplitOut, {
          disableDotNotation,
          nodeId: null,
          label: "fieldToSplitOut",
        });
      } catch (err) {
        if (err instanceof FlowValidationError) {
          ctx.addIssue({ code: "custom", path: ["fieldToSplitOut"], message: err.message });
        } else {
          throw err;
        }
      }

      if (val.options.destinationFieldName !== undefined) {
        try {
          parseFieldPath(val.options.destinationFieldName, {
            disableDotNotation,
            nodeId: null,
            label: "options.destinationFieldName",
          });
        } catch (err) {
          if (err instanceof FlowValidationError) {
            ctx.addIssue({ code: "custom", path: ["options", "destinationFieldName"], message: err.message });
          } else {
            throw err;
          }
        }
      }

      if (val.include === "selectedOtherFields") {
        if (!Array.isArray(val.fieldsToInclude) || val.fieldsToInclude.length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["fieldsToInclude"],
            message: 'include "selectedOtherFields" requires a non-empty fieldsToInclude array',
          });
        }
      }

      if (Array.isArray(val.fieldsToInclude)) {
        for (let i = 0; i < val.fieldsToInclude.length; i += 1) {
          try {
            parseFieldPath(val.fieldsToInclude[i], {
              disableDotNotation,
              nodeId: null,
              label: "fieldsToInclude",
            });
          } catch (err) {
            if (err instanceof FlowValidationError) {
              ctx.addIssue({ code: "custom", path: ["fieldsToInclude", i], message: err.message });
            } else {
              throw err;
            }
          }
        }
      }
    }),

  async execute(ctx) {
    const { fieldToSplitOut, include, fieldsToInclude, options } = ctx.params;
    const disableDotNotation = options.disableDotNotation;

    const splitSegments = parseFieldPath(fieldToSplitOut, {
      disableDotNotation,
      nodeId: ctx.nodeId,
      label: "fieldToSplitOut",
    });
    const leafName = disableDotNotation ? fieldToSplitOut : splitSegments[splitSegments.length - 1];
    const destSegments =
      options.destinationFieldName !== undefined
        ? parseFieldPath(options.destinationFieldName, {
            disableDotNotation,
            nodeId: ctx.nodeId,
            label: "options.destinationFieldName",
          })
        : [leafName];
    const includeSegmentList =
      include === "selectedOtherFields"
        ? (fieldsToInclude || []).map((fieldPath) =>
            parseFieldPath(fieldPath, {
              disableDotNotation,
              nodeId: ctx.nodeId,
              label: "fieldsToInclude",
            })
          )
        : [];

    const incoming = ctx.getInputItems();
    const resultItems = [];

    for (let parentIdx = 0; parentIdx < incoming.length; parentIdx += 1) {
      const item = incoming[parentIdx];
      const parentJson = item?.json;
      const target = getByPath(parentJson, splitSegments);

      if (target === undefined) {
        continue;
      }

      if (!Array.isArray(target)) {
        throw new FlowValidationError(`Field "${fieldToSplitOut}" is not an array`, {
          code: "FLOW_SPLIT_OUT_NOT_ARRAY",
          nodeId: ctx.nodeId,
        });
      }

      if (resultItems.length + target.length > MAX_SPLIT_OUT_ITEMS) {
        throw new FlowValidationError(
          `core.split_out output exceeds maximum allowed item limit (${MAX_SPLIT_OUT_ITEMS})`,
          { code: "FLOW_SPLIT_OUT_LIMIT_EXCEEDED", nodeId: ctx.nodeId }
        );
      }

      let parentBase = null;
      if (include === "allOtherFields") {
        parentBase = sanitizeParentWithoutPath(parentJson, splitSegments, ctx.nodeId, 0);
      } else if (include === "selectedOtherFields") {
        parentBase = {};
        for (const incSegments of includeSegmentList) {
          const val = getByPath(parentJson, incSegments);
          if (val !== undefined) {
            setByPath(parentBase, incSegments, sanitizeValueRecursive(val, ctx.nodeId, 0));
          }
        }
      }

      for (const el of target) {
        const sanitizedEl = sanitizeValueRecursive(el, ctx.nodeId, 0);
        let out;

        if (include === "noOtherFields") {
          if (options.destinationFieldName !== undefined) {
            out = {};
            setByPath(out, destSegments, sanitizedEl);
          } else if (isPlainObject(sanitizedEl)) {
            out = sanitizedEl;
          } else {
            out = {};
            setOwnProp(out, leafName, sanitizedEl);
          }
        } else {
          out = structuredClone(parentBase);
          setByPath(out, destSegments, sanitizedEl);
        }

        resultItems.push({ json: out, pairedItem: { item: parentIdx } });
      }
    }

    if (resultItems.length === 0) {
      return {
        kind: "branch",
        outputs: [[]],
      };
    }

    return {
      kind: "output",
      outputs: [resultItems],
    };
  },
};

export default splitOutNode;
