/**
 * Built-in Sort Public Base Node (`core.sort@1`, visibility: "public").
 *
 * Pure n8n-aligned Sort node under Rule R21 (imports ONLY `#shared` and `../errors.js`):
 *   - Runs once across the full incoming item batch (NOT `runPerItem`).
 *   - Supports `type: "simple"` (multi-field stable ascending/descending sort with optional
 *     `options.disableDotNotation`) and `type: "random"` (Fisher-Yates shuffle).
 *   - Omits n8n's `code` sort mode for zero-`eval` security.
 *   - Enforces `MAX_SORT_FIELDS = 20`, `MAX_SORT_DOT_DEPTH = 10`, and `FORBIDDEN_KEYS`
 *     prototype-key blocking without mutating incoming items.
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

export const DEFAULT_SORT_TIMEOUT_MS = 5_000;
export const MAX_SORT_FIELDS = 20;
export const MAX_SORT_DOT_DEPTH = 10;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HAS_OWN = Object.prototype.hasOwnProperty;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseFieldPath(rawPath, { disableDotNotation, nodeId }) {
  if (disableDotNotation) {
    if (FORBIDDEN_KEYS.has(rawPath)) {
      throw new FlowValidationError(`Forbidden field key "${rawPath}" in core.sort`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    return [rawPath];
  }

  const segments = rawPath.split(".");
  if (segments.length > MAX_SORT_DOT_DEPTH) {
    throw new FlowValidationError(
      `Field path "${rawPath}" exceeds maximum dot depth of ${MAX_SORT_DOT_DEPTH}`,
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
      throw new FlowValidationError(`Forbidden field key "${seg}" in core.sort`, {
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
      return undefined;
    }
    if (Array.isArray(curr)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= curr.length) {
        return undefined;
      }
      curr = curr[idx];
      continue;
    }
    if (!HAS_OWN.call(curr, seg)) {
      return undefined;
    }
    curr = curr[seg];
  }
  return curr;
}

function valueRank(val) {
  if (val === undefined || val === null) return 5;
  if (typeof val === "number") return Number.isNaN(val) ? 5 : 0;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? 5 : 1;
  if (typeof val === "boolean") return 2;
  if (typeof val === "string") return 3;
  return 4;
}

function compareValues(a, b) {
  const rankA = valueRank(a);
  const rankB = valueRank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (rankA === 5) return 0; // both null/undefined/NaN
  if (rankA === 0) return a - b;
  if (rankA === 1) return a.getTime() - b.getTime();
  if (rankA === 2) return Number(a) - Number(b);
  if (rankA === 3) return a < b ? -1 : a > b ? 1 : 0;

  let strA = "";
  let strB = "";
  try {
    strA = JSON.stringify(a) ?? "";
  } catch {
    strA = String(a);
  }
  try {
    strB = JSON.stringify(b) ?? "";
  } catch {
    strB = String(b);
  }
  return strA < strB ? -1 : strA > strB ? 1 : 0;
}

const SortFieldSchema = z
  .object({
    fieldName: z.string().trim().min(1, "fieldName must not be empty"),
    order: z.enum(["ascending", "descending"]).default("ascending"),
  })
  .strict();

const SortOptionsSchema = z
  .object({
    disableDotNotation: z.boolean().default(false),
  })
  .strict()
  .default({ disableDotNotation: false });

const SortParamsSchema = z
  .object({
    type: z.enum(["simple", "random"]).default("simple"),
    sortFields: z
      .array(SortFieldSchema)
      .min(1, "sortFields must contain at least one field")
      .max(MAX_SORT_FIELDS, `sortFields must contain at most ${MAX_SORT_FIELDS} fields`)
      .optional(),
    options: SortOptionsSchema,
    timeoutMs: z.number().finite().positive().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.type === "simple") {
      if (!data.sortFields || data.sortFields.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["sortFields"],
          message: 'sortFields is required when type is "simple"',
        });
      }
    } else if (data.type === "random") {
      if (data.sortFields !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["sortFields"],
          message: 'sortFields must not be provided when type is "random"',
        });
      }
    }
  });

export const sortNode = Object.freeze({
  defaultTimeoutMs: DEFAULT_SORT_TIMEOUT_MS,
  description: {
    name: "core.sort",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Sort",
    category: "core",
    summary: "Sorts incoming items by one or more fields (ascending/descending) or shuffles randomly.",
    capabilities: ["core.sort"],
    defaultTimeoutMs: DEFAULT_SORT_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Output" }],
    properties: [
      {
        key: "type",
        type: "options",
        displayName: "Type",
        default: "simple",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "simple", label: "Simple" },
          { value: "random", label: "Random" },
        ],
      },
      {
        key: "sortFields",
        type: "json",
        displayName: "Fields To Sort By",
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
  paramsSchema: SortParamsSchema,

  async execute(ctx) {
    const incoming = ctx.getInputItems();
    if (incoming.length === 0) {
      return { kind: "branch", outputs: [[]] };
    }

    const cloned = incoming.map((item, idx) => ({
      idx,
      item: {
        json: item?.json !== undefined ? structuredClone(item.json) : {},
        pairedItem: { item: idx },
      },
    }));

    if (ctx.params.type === "random") {
      for (let i = cloned.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = cloned[i];
        cloned[i] = cloned[j];
        cloned[j] = tmp;
      }
      return { kind: "output", outputs: [cloned.map((entry) => entry.item)] };
    }

    const disableDotNotation = ctx.params.options?.disableDotNotation === true;
    const compiledFields = ctx.params.sortFields.map((spec) => ({
      segments: parseFieldPath(spec.fieldName, { disableDotNotation, nodeId: ctx.nodeId }),
      dir: spec.order === "descending" ? -1 : 1,
    }));

    cloned.sort((a, b) => {
      const jsonA = isPlainObject(a.item.json) || Array.isArray(a.item.json) ? a.item.json : {};
      const jsonB = isPlainObject(b.item.json) || Array.isArray(b.item.json) ? b.item.json : {};
      for (const field of compiledFields) {
        const valA = getValueAtPath(jsonA, field.segments);
        const valB = getValueAtPath(jsonB, field.segments);
        const cmp = compareValues(valA, valB);
        if (cmp !== 0) {
          return cmp * field.dir;
        }
      }
      return a.idx - b.idx;
    });

    return { kind: "output", outputs: [cloned.map((entry) => entry.item)] };
  },
});
