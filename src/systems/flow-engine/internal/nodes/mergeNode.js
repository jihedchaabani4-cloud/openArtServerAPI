/**
 * Built-in Multi-Input Merge Public Base Node (`core.merge@1`, visibility: "public").
 *
 * Pure n8n v3.3-style Merge node under Rule R21 (imports ONLY `#shared` and `../errors.js`):
 *   - Declares `allowMultipleInputs: true` so `FlowExecutor` / `flowValidator` route 2..10
 *     converging branches cleanly without hardcoding node names in the engine.
 *   - Supports n8n v3.3 modes:
 *       - `append`: concatenates items from all input ports in order (ideal for re-converging
 *         `core.if` / `core.switch` branches into a single shared downstream pipeline).
 *       - `combine`: merges fields across inputs via `combineByPosition`, `combineByFields`
 *         (`keepMatches` | `enrichInput1` | `enrichInput2` | `keepEverything`), or `combineAll`.
 *       - `chooseBranch`: forwards items from a single chosen input port (`useDataOfInput`).
 *   - Enforces prototype-key safety and bounded output cardinality (`MAX_MERGE_OUTPUT_ITEMS = 1000`).
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

export const DEFAULT_MERGE_TIMEOUT_MS = 5_000;
export const MAX_MERGE_INPUTS = 10;
export const MAX_MERGE_FIELDS = 10;
export const MAX_MERGE_OUTPUT_ITEMS = 1_000;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function setOwnProp(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneSafeJson(obj) {
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    setOwnProp(out, k, structuredClone(v));
  }
  return out;
}

function mergeJsonObjects(objects, clashHandling = "preferLast") {
  const out = {};
  for (const obj of objects) {
    if (!isPlainObject(obj)) continue;
    for (const [k, v] of Object.entries(obj)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (clashHandling === "preferFirst" && Object.prototype.hasOwnProperty.call(out, k)) {
        continue;
      }
      setOwnProp(out, k, structuredClone(v));
    }
  }
  return out;
}

function assertValidFieldPath(rawPath, { disableDotNotation, nodeId }) {
  if (disableDotNotation) {
    if (FORBIDDEN_KEYS.has(rawPath)) {
      throw new FlowValidationError(`Forbidden field key "${rawPath}" in core.merge`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    return [rawPath];
  }

  const segments = rawPath.split(".");
  for (const seg of segments) {
    if (seg.length === 0 || FORBIDDEN_KEYS.has(seg)) {
      throw new FlowValidationError(`Invalid or forbidden field path "${rawPath}" in core.merge`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
  }
  return segments;
}

function readFieldPath(obj, rawPath, { disableDotNotation, nodeId }) {
  const segments = assertValidFieldPath(rawPath, { disableDotNotation, nodeId });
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

function fieldValuesMatch(a, b, fuzzyCompare) {
  if (a === b) return true;
  if (!fuzzyCompare) return false;
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined);
  }
  if (typeof a === "object" || typeof b === "object") return false;
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

function assertOutputCap(count, nodeId) {
  if (count > MAX_MERGE_OUTPUT_ITEMS) {
    throw new FlowValidationError(
      `core.merge output exceeds maximum allowed item limit (${MAX_MERGE_OUTPUT_ITEMS})`,
      { code: "FLOW_MERGE_LIMIT_EXCEEDED", nodeId }
    );
  }
}

const MergeByFieldSchema = z
  .object({
    field1: z.string().trim().min(1).max(128),
    field2: z.string().trim().min(1).max(128),
  })
  .strict();

const MergeOptionsSchema = z
  .object({
    includeUnpaired: z.boolean().default(false),
    clashHandling: z.enum(["preferLast", "preferFirst"]).default("preferLast"),
    fuzzyCompare: z.boolean().default(false),
    disableDotNotation: z.boolean().default(false),
  })
  .strict()
  .default({
    includeUnpaired: false,
    clashHandling: "preferLast",
    fuzzyCompare: false,
    disableDotNotation: false,
  });

export const mergeNode = {
  defaultTimeoutMs: DEFAULT_MERGE_TIMEOUT_MS,
  allowMultipleInputs: true,

  description: {
    name: "core.merge",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Merge",
    category: "core",
    summary:
      "Merges data from multiple converging workflow branches via Append, Combine (by position, matching fields, or all), or Choose Branch (n8n Merge v3.3).",
    capabilities: ["core.merge"],
    defaultTimeoutMs: DEFAULT_MERGE_TIMEOUT_MS,
    dynamicInputs: true,
    inputs: [
      { key: "input_0", type: "main", displayName: "Input 1", required: false },
      { key: "input_1", type: "main", displayName: "Input 2", required: false },
    ],
    outputs: [{ key: "main", type: "main", displayName: "Output" }],
    properties: [
      {
        key: "mode",
        displayName: "Mode",
        type: "options",
        default: "append",
        options: [
          { value: "append", label: "Append" },
          { value: "combine", label: "Combine" },
          { value: "chooseBranch", label: "Choose Branch" },
        ],
        required: false,
      },
      {
        key: "combineBy",
        displayName: "Combine By",
        type: "options",
        default: "combineByPosition",
        options: [
          { value: "combineByPosition", label: "Position" },
          { value: "combineByFields", label: "Matching Fields" },
          { value: "combineAll", label: "All Possible Combinations" },
        ],
        required: false,
      },
      {
        key: "mergeByFields",
        displayName: "Fields to Match",
        type: "json",
        required: false,
      },
      {
        key: "joinMode",
        displayName: "Output Type",
        type: "options",
        default: "keepMatches",
        options: [
          { value: "keepMatches", label: "Keep Matches (Inner Join)" },
          { value: "enrichInput1", label: "Enrich Input 1 (Left Join)" },
          { value: "enrichInput2", label: "Enrich Input 2 (Right Join)" },
          { value: "keepEverything", label: "Keep Everything (Full Outer Join)" },
        ],
        required: false,
      },
      {
        key: "useDataOfInput",
        displayName: "Output Data From Input (0-based)",
        type: "number",
        default: 0,
        required: false,
      },
      {
        key: "numberInputs",
        displayName: "Number of Inputs",
        type: "number",
        default: 2,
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
      mode: z.enum(["append", "combine", "chooseBranch"]).default("append"),
      combineBy: z
        .enum(["combineByPosition", "combineByFields", "combineAll"])
        .default("combineByPosition"),
      mergeByFields: z.array(MergeByFieldSchema).min(1).max(MAX_MERGE_FIELDS).optional(),
      joinMode: z
        .enum(["keepMatches", "enrichInput1", "enrichInput2", "keepEverything"])
        .default("keepMatches"),
      useDataOfInput: z.number().int().min(0).max(MAX_MERGE_INPUTS - 1).default(0),
      numberInputs: z.number().int().min(2).max(MAX_MERGE_INPUTS).default(2),
      options: MergeOptionsSchema,
      timeoutMs: z.number().positive().optional(),
    })
    .strict()
    .superRefine((val, ctx) => {
      if (val.mode === "combine" && val.combineBy === "combineByFields") {
        if (!Array.isArray(val.mergeByFields) || val.mergeByFields.length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["mergeByFields"],
            message: 'combineBy "combineByFields" requires a non-empty mergeByFields array',
          });
        }
      }
    }),

  async execute(ctx) {
    const { mode, combineBy, mergeByFields, joinMode, useDataOfInput, options } = ctx.params;
    const ports = ctx.getInputPorts();
    let resultItems = [];

    if (mode === "append") {
      for (const portItems of ports) {
        for (const item of portItems) {
          resultItems.push({ json: cloneSafeJson(item?.json) });
          assertOutputCap(resultItems.length, ctx.nodeId);
        }
      }
    } else if (mode === "chooseBranch") {
      const chosen = ports[useDataOfInput] || [];
      resultItems = chosen.map((item) => ({ json: cloneSafeJson(item?.json) }));
    } else if (mode === "combine") {
      if (combineBy === "combineByPosition") {
        if (ports.length > 0) {
          const lengths = ports.map((p) => p.length);
          const count = options.includeUnpaired ? Math.max(...lengths) : Math.min(...lengths);
          assertOutputCap(count, ctx.nodeId);
          for (let i = 0; i < count; i += 1) {
            const objs = [];
            for (const portItems of ports) {
              if (i < portItems.length && isPlainObject(portItems[i]?.json)) {
                objs.push(portItems[i].json);
              }
            }
            resultItems.push({ json: mergeJsonObjects(objs, options.clashHandling) });
          }
        }
      } else if (combineBy === "combineAll") {
        const input1 = ports[0] || [];
        const input2 = ports[1] || [];
        assertOutputCap(input1.length * input2.length, ctx.nodeId);
        for (const item1 of input1) {
          for (const item2 of input2) {
            resultItems.push({
              json: mergeJsonObjects([item1?.json, item2?.json], options.clashHandling),
            });
          }
        }
      } else if (combineBy === "combineByFields") {
        const input1 = ports[0] || [];
        const input2 = ports[1] || [];
        const matchedInput2Indices = new Set();

        // Pre-validate field paths even when inputs are empty so forbidden keys always fail closed
        for (const pair of mergeByFields) {
          readFieldPath({}, pair.field1, {
            disableDotNotation: options.disableDotNotation,
            nodeId: ctx.nodeId,
          });
          readFieldPath({}, pair.field2, {
            disableDotNotation: options.disableDotNotation,
            nodeId: ctx.nodeId,
          });
        }

        const isPairMatch = (item1, item2) =>
          mergeByFields.every((pair) => {
            const v1 = readFieldPath(item1?.json, pair.field1, {
              disableDotNotation: options.disableDotNotation,
              nodeId: ctx.nodeId,
            });
            const v2 = readFieldPath(item2?.json, pair.field2, {
              disableDotNotation: options.disableDotNotation,
              nodeId: ctx.nodeId,
            });
            return fieldValuesMatch(v1, v2, options.fuzzyCompare);
          });

        if (joinMode === "enrichInput2") {
          for (const item2 of input2) {
            let found = false;
            for (const item1 of input1) {
              if (isPairMatch(item1, item2)) {
                found = true;
                resultItems.push({
                  json: mergeJsonObjects([item1?.json, item2?.json], options.clashHandling),
                });
                assertOutputCap(resultItems.length, ctx.nodeId);
              }
            }
            if (!found) {
              resultItems.push({ json: cloneSafeJson(item2?.json) });
              assertOutputCap(resultItems.length, ctx.nodeId);
            }
          }
        } else {
          for (const item1 of input1) {
            let found = false;
            for (let j = 0; j < input2.length; j += 1) {
              const item2 = input2[j];
              if (isPairMatch(item1, item2)) {
                found = true;
                matchedInput2Indices.add(j);
                resultItems.push({
                  json: mergeJsonObjects([item1?.json, item2?.json], options.clashHandling),
                });
                assertOutputCap(resultItems.length, ctx.nodeId);
              }
            }
            if (!found && (joinMode === "enrichInput1" || joinMode === "keepEverything")) {
              resultItems.push({ json: cloneSafeJson(item1?.json) });
              assertOutputCap(resultItems.length, ctx.nodeId);
            }
          }

          if (joinMode === "keepEverything") {
            for (let j = 0; j < input2.length; j += 1) {
              if (!matchedInput2Indices.has(j)) {
                resultItems.push({ json: cloneSafeJson(input2[j]?.json) });
                assertOutputCap(resultItems.length, ctx.nodeId);
              }
            }
          }
        }
      }
    }

    if (resultItems.length === 0) {
      return { kind: "branch", outputs: [[]] };
    }

    return {
      kind: "output",
      outputs: [resultItems],
    };
  },
};

export default mergeNode;
