/**
 * Built-in Aggregate Public Base Node (`core.aggregate@1`, visibility: "public").
 *
 * Pure n8n-style Aggregate node under Rule R21 (imports ONLY `#shared` and `../errors.js`):
 *   - Runs once across the full incoming item batch (NOT `runPerItem`) to combine multiple
 *     items into a single structured output item.
 *   - Supports `aggregate: "aggregateIndividualFields"` (default: gathers individual field
 *     paths into named arrays with optional `renameField` / `outputFieldName`, `mergeLists`,
 *     `keepMissingAndNull`, and `disableDotNotation`) and `aggregate: "aggregateAllItemData"`
 *     (collects full, specified, or excluded-fields items into `destinationFieldName`, default `"data"`).
 *   - Enforces `MAX_AGGREGATE_ELEMENTS = 1_000`, `MAX_AGGREGATE_DOT_DEPTH = 10`,
 *     `MAX_AGGREGATE_NESTING_DEPTH = 20`, deep `Object.getOwnPropertyNames` prototype-key blocking
 *     (`__proto__`, `constructor`, `prototype`), and `Date`/non-plain object preservation.
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

export const DEFAULT_AGGREGATE_TIMEOUT_MS = 5_000;
export const MAX_AGGREGATE_ELEMENTS = 1_000;
export const MAX_AGGREGATE_FIELDS = 50;
export const MAX_AGGREGATE_DOT_DEPTH = 10;
export const MAX_AGGREGATE_NESTING_DEPTH = 20;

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
    throw new FlowValidationError(`Forbidden field key "${key}" in core.aggregate`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
}

function parseFieldPath(rawPath, { disableDotNotation, nodeId, label }) {
  if (disableDotNotation) {
    if (FORBIDDEN_KEYS.has(rawPath)) {
      throw new FlowValidationError(`Forbidden field key "${rawPath}" in core.aggregate ${label}`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    return [rawPath];
  }

  const segments = rawPath.split(".");
  if (segments.length > MAX_AGGREGATE_DOT_DEPTH) {
    throw new FlowValidationError(
      `Field path "${rawPath}" exceeds maximum dot-notation depth (${MAX_AGGREGATE_DOT_DEPTH})`,
      { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
    );
  }
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new FlowValidationError(`Invalid dot-notation field path "${rawPath}" in core.aggregate ${label}`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    assertSafeKey(seg, nodeId);
  }
  return segments;
}

function sanitizeValueRecursive(value, nodeId, depth = 0) {
  if (depth > MAX_AGGREGATE_NESTING_DEPTH) {
    throw new FlowValidationError(
      `core.aggregate value exceeds maximum nesting depth (${MAX_AGGREGATE_NESTING_DEPTH})`,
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
      throw new FlowValidationError("core.aggregate value is not cloneable", {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
  }
  return value;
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

function deleteByPath(target, segments) {
  if (!isPlainObject(target) || segments.length === 0) return;
  let cursor = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) {
      return;
    }
    cursor = cursor[seg];
  }
  const leaf = segments[segments.length - 1];
  if (isPlainObject(cursor) && Object.prototype.hasOwnProperty.call(cursor, leaf)) {
    delete cursor[leaf];
  }
}

function assertElementCap(count, nodeId) {
  if (count > MAX_AGGREGATE_ELEMENTS) {
    throw new FlowValidationError(
      `core.aggregate output exceeds maximum allowed element limit (${MAX_AGGREGATE_ELEMENTS})`,
      { code: "FLOW_AGGREGATE_LIMIT_EXCEEDED", nodeId }
    );
  }
}

const FieldToAggregateSchema = z
  .object({
    fieldToAggregate: z.string().trim().min(1, "fieldToAggregate must be non-empty").max(128),
    renameField: z.boolean().default(false),
    outputFieldName: z.string().trim().min(1, "outputFieldName must be non-empty").max(128).optional(),
  })
  .strict();

const AggregateOptionsSchema = z
  .object({
    disableDotNotation: z.boolean().default(false),
    mergeLists: z.boolean().default(false),
    keepMissingAndNull: z.boolean().default(false),
  })
  .strict()
  .default({
    disableDotNotation: false,
    mergeLists: false,
    keepMissingAndNull: false,
  });

export const aggregateNode = {
  defaultTimeoutMs: DEFAULT_AGGREGATE_TIMEOUT_MS,

  description: {
    name: "core.aggregate",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Aggregate",
    category: "core",
    summary:
      "Combines multiple incoming items into a single item by aggregating individual fields into arrays or collecting all item data into a destination field (n8n Aggregate).",
    capabilities: ["core.aggregate"],
    defaultTimeoutMs: DEFAULT_AGGREGATE_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Output" }],
    properties: [
      {
        key: "aggregate",
        displayName: "Aggregate",
        type: "options",
        default: "aggregateIndividualFields",
        options: [
          { value: "aggregateIndividualFields", label: "Individual Fields" },
          { value: "aggregateAllItemData", label: "All Item Data (Into a Single List)" },
        ],
        required: false,
      },
      {
        key: "fieldsToAggregate",
        displayName: "Fields to Aggregate",
        type: "json",
        required: false,
      },
      {
        key: "destinationFieldName",
        displayName: "Put Output in Field",
        type: "string",
        default: "data",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "include",
        displayName: "Include",
        type: "options",
        default: "allFields",
        options: [
          { value: "allFields", label: "All Fields" },
          { value: "specifiedFields", label: "Specified Fields" },
          { value: "allFieldsExcept", label: "All Fields Except" },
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
        key: "fieldsToExclude",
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
      aggregate: z
        .enum(["aggregateIndividualFields", "aggregateAllItemData"])
        .default("aggregateIndividualFields"),
      fieldsToAggregate: z.array(FieldToAggregateSchema).min(1).max(MAX_AGGREGATE_FIELDS).optional(),
      destinationFieldName: z.string().trim().min(1).max(128).default("data"),
      include: z.enum(["allFields", "specifiedFields", "allFieldsExcept"]).default("allFields"),
      fieldsToInclude: z.array(z.string().trim().min(1).max(128)).min(1).max(MAX_AGGREGATE_FIELDS).optional(),
      fieldsToExclude: z.array(z.string().trim().min(1).max(128)).min(1).max(MAX_AGGREGATE_FIELDS).optional(),
      options: AggregateOptionsSchema,
      timeoutMs: z.number().positive().optional(),
    })
    .strict()
    .superRefine((val, ctx) => {
      const disableDotNotation = val.options.disableDotNotation;
      const checkPath = (rawPath, issuePath, label) => {
        try {
          parseFieldPath(rawPath, { disableDotNotation, nodeId: null, label });
        } catch (err) {
          if (err instanceof FlowValidationError) {
            ctx.addIssue({ code: "custom", path: issuePath, message: err.message });
          } else {
            throw err;
          }
        }
      };

      checkPath(val.destinationFieldName, ["destinationFieldName"], "destinationFieldName");

      if (val.aggregate === "aggregateIndividualFields") {
        if (!Array.isArray(val.fieldsToAggregate) || val.fieldsToAggregate.length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["fieldsToAggregate"],
            message: 'aggregate "aggregateIndividualFields" requires a non-empty fieldsToAggregate array',
          });
        }
      }

      if (Array.isArray(val.fieldsToAggregate)) {
        for (let i = 0; i < val.fieldsToAggregate.length; i += 1) {
          const rule = val.fieldsToAggregate[i];
          checkPath(rule.fieldToAggregate, ["fieldsToAggregate", i, "fieldToAggregate"], "fieldToAggregate");
          if (rule.renameField) {
            if (!rule.outputFieldName) {
              ctx.addIssue({
                code: "custom",
                path: ["fieldsToAggregate", i, "outputFieldName"],
                message: "renameField: true requires a non-empty outputFieldName",
              });
            } else {
              checkPath(rule.outputFieldName, ["fieldsToAggregate", i, "outputFieldName"], "outputFieldName");
            }
          } else if (rule.outputFieldName !== undefined) {
            checkPath(rule.outputFieldName, ["fieldsToAggregate", i, "outputFieldName"], "outputFieldName");
          }
        }
      }

      if (val.aggregate === "aggregateAllItemData") {
        if (val.include === "specifiedFields" && (!Array.isArray(val.fieldsToInclude) || val.fieldsToInclude.length === 0)) {
          ctx.addIssue({
            code: "custom",
            path: ["fieldsToInclude"],
            message: 'include "specifiedFields" requires a non-empty fieldsToInclude array',
          });
        }
        if (val.include === "allFieldsExcept" && (!Array.isArray(val.fieldsToExclude) || val.fieldsToExclude.length === 0)) {
          ctx.addIssue({
            code: "custom",
            path: ["fieldsToExclude"],
            message: 'include "allFieldsExcept" requires a non-empty fieldsToExclude array',
          });
        }
      }

      if (Array.isArray(val.fieldsToInclude)) {
        for (let i = 0; i < val.fieldsToInclude.length; i += 1) {
          checkPath(val.fieldsToInclude[i], ["fieldsToInclude", i], "fieldsToInclude");
        }
      }
      if (Array.isArray(val.fieldsToExclude)) {
        for (let i = 0; i < val.fieldsToExclude.length; i += 1) {
          checkPath(val.fieldsToExclude[i], ["fieldsToExclude", i], "fieldsToExclude");
        }
      }
    }),

  async execute(ctx) {
    const {
      aggregate,
      fieldsToAggregate,
      destinationFieldName,
      include,
      fieldsToInclude,
      fieldsToExclude,
      options,
    } = ctx.params;

    const incoming = ctx.getInputItems();
    if (incoming.length === 0) {
      return {
        kind: "branch",
        outputs: [[]],
      };
    }

    const disableDotNotation = options.disableDotNotation;

    if (aggregate === "aggregateIndividualFields") {
      const output = {};

      for (const rule of fieldsToAggregate) {
        const sourceSegments = parseFieldPath(rule.fieldToAggregate, {
          disableDotNotation,
          nodeId: ctx.nodeId,
          label: "fieldToAggregate",
        });
        const leafName = disableDotNotation
          ? rule.fieldToAggregate
          : sourceSegments[sourceSegments.length - 1];
        const targetSegments = rule.renameField
          ? parseFieldPath(rule.outputFieldName, {
              disableDotNotation,
              nodeId: ctx.nodeId,
              label: "outputFieldName",
            })
          : [leafName];

        const collected = [];

        for (const item of incoming) {
          const val = getByPath(item?.json, sourceSegments);

          if (val === undefined || val === null) {
            if (options.keepMissingAndNull) {
              assertElementCap(collected.length + 1, ctx.nodeId);
              collected.push(null);
            }
            continue;
          }

          if (options.mergeLists && Array.isArray(val)) {
            for (const el of val) {
              if (el === undefined || el === null) {
                if (options.keepMissingAndNull) {
                  assertElementCap(collected.length + 1, ctx.nodeId);
                  collected.push(null);
                }
                continue;
              }
              assertElementCap(collected.length + 1, ctx.nodeId);
              collected.push(sanitizeValueRecursive(el, ctx.nodeId, 0));
            }
            continue;
          }

          assertElementCap(collected.length + 1, ctx.nodeId);
          collected.push(sanitizeValueRecursive(val, ctx.nodeId, 0));
        }

        setByPath(output, targetSegments, collected);
      }

      const pairedItem = incoming.map((_, idx) => ({ item: idx }));
      return {
        kind: "output",
        outputs: [[{ json: output, pairedItem }]],
      };
    }

    // aggregate === "aggregateAllItemData"
    assertElementCap(incoming.length, ctx.nodeId);

    const destSegments = parseFieldPath(destinationFieldName, {
      disableDotNotation,
      nodeId: ctx.nodeId,
      label: "destinationFieldName",
    });

    const includeSegmentList =
      include === "specifiedFields"
        ? (fieldsToInclude || []).map((p) =>
            parseFieldPath(p, { disableDotNotation, nodeId: ctx.nodeId, label: "fieldsToInclude" })
          )
        : [];
    const excludeSegmentList =
      include === "allFieldsExcept"
        ? (fieldsToExclude || []).map((p) =>
            parseFieldPath(p, { disableDotNotation, nodeId: ctx.nodeId, label: "fieldsToExclude" })
          )
        : [];

    const mapped = incoming.map((item) => {
      const json = item?.json;
      if (include === "allFields") {
        return isPlainObject(json) ? sanitizeValueRecursive(json, ctx.nodeId, 0) : {};
      }
      if (include === "specifiedFields") {
        const entry = {};
        for (const incSegments of includeSegmentList) {
          const val = getByPath(json, incSegments);
          if (val !== undefined) {
            setByPath(entry, incSegments, sanitizeValueRecursive(val, ctx.nodeId, 0));
          }
        }
        return entry;
      }
      // allFieldsExcept
      const entry = isPlainObject(json) ? sanitizeValueRecursive(json, ctx.nodeId, 0) : {};
      for (const excSegments of excludeSegmentList) {
        deleteByPath(entry, excSegments);
      }
      return entry;
    });

    const output = {};
    setByPath(output, destSegments, mapped);
    const pairedItem = incoming.map((_, idx) => ({ item: idx }));

    return {
      kind: "output",
      outputs: [[{ json: output, pairedItem }]],
    };
  },
};

export default aggregateNode;
