/**
 * Built-in Multi-Input Merge Base Node (`core.merge@1`).
 *
 * Pure n8n v3.3-style Merge node under Rule R21 (imports ONLY `#shared` and `../errors.js`):
 *   - Declares `description.dynamicInputs: true` so `FlowExecutor` / `flowValidator` route 2..10
 *     converging branches cleanly without hardcoding node names in the engine.
 *   - Supports n8n v3.3 modes:
 *       - `append`: concatenates items from all input ports in order (ideal for re-converging
 *         `core.if` / `core.switch` branches into a single shared downstream pipeline).
 *       - `combine`: merges fields across inputs via `combineByPosition`, `combineByFields`
 *         (`keepMatches` | `keepNonMatches` | `enrichInput1` | `enrichInput2` | `keepEverything`), or `combineAll`.
 *       - `chooseBranch`: forwards items from a single chosen input port (`useDataOfInput`).
 *   - Enforces prototype-key safety and bounded output cardinality (`MAX_MERGE_OUTPUT_ITEMS = 1000`).
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";
import {
  MAX_OBJECT_DEPTH,
  getByPath,
  isPlainObject,
  parseFieldPath,
  sanitizeValueRecursive,
  setOwnProp,
} from "../schema/objectUtils.js";

export const DEFAULT_MERGE_TIMEOUT_MS = 5_000;
export const MAX_MERGE_INPUTS = 10;
export const MAX_MERGE_FIELDS = 10;
export const MAX_MERGE_OUTPUT_ITEMS = 1_000;
export const MAX_MERGE_DEPTH = MAX_OBJECT_DEPTH;

function cloneSafeJson(obj, nodeId = null) {
  return isPlainObject(obj) ? sanitizeValueRecursive(obj, { nodeId, label: "core.merge" }) : {};
}

function mergePreSanitizedObjects(objects, clashHandling = "preferLast") {
  const out = {};
  for (const obj of objects) {
    if (!isPlainObject(obj)) continue;
    for (const [k, v] of Object.entries(obj)) {
      if (clashHandling === "preferFirst" && Object.prototype.hasOwnProperty.call(out, k)) {
        continue;
      }
      setOwnProp(out, k, structuredClone(v));
    }
  }
  return out;
}

function mergeJsonObjects(objects, clashHandling = "preferLast", nodeId = null) {
  const sanitizedObjs = [];
  for (const obj of objects) {
    if (!isPlainObject(obj)) continue;
    sanitizedObjs.push(sanitizeValueRecursive(obj, { nodeId, label: "core.merge" }));
  }
  return mergePreSanitizedObjects(sanitizedObjs, clashHandling);
}

function fieldValuesMatch(a, b, fuzzyCompare) {
  if (a === undefined || b === undefined) return false;
  if (
    (typeof a === "number" && !Number.isFinite(a)) ||
    (typeof b === "number" && !Number.isFinite(b))
  ) {
    return false;
  }
  if (a === b) return true;
  if (!fuzzyCompare) return false;
  if (a === null || b === null) {
    return a === null && b === null;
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
  executionMode: "batch",

  description: {
    name: "core.merge",
    version: 1,
    layer: "base",
    displayName: "Merge",
    category: "core",
    summary:
      "Merges data from multiple converging workflow branches via Append, Combine (by position, matching fields, or all), or Choose Branch (n8n Merge v3.3).",
    capabilities: ["core.merge"],
    defaultTimeoutMs: DEFAULT_MERGE_TIMEOUT_MS,
    dynamicInputs: true,
    maxInputs: MAX_MERGE_INPUTS,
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
          { value: "keepNonMatches", label: "Keep Non-Matches (Anti-Join)" },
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
        .enum(["keepMatches", "keepNonMatches", "enrichInput1", "enrichInput2", "keepEverything"])
        .default("keepMatches"),
      useDataOfInput: z.number().int().min(0).max(MAX_MERGE_INPUTS - 1).default(0),
      numberInputs: z.number().int().min(2).max(MAX_MERGE_INPUTS).default(2),
      options: MergeOptionsSchema,
      timeoutMs: z.number().positive().optional(),
    })
    .strict()
    .superRefine((val, ctx) => {
      if (val.mode === "combine" && val.combineBy === "combineByFields") {
        if (val.numberInputs !== 2) {
          ctx.addIssue({
            code: "custom",
            path: ["numberInputs"],
            message: 'combineBy "combineByFields" requires numberInputs to be 2',
          });
        }
        if (!Array.isArray(val.mergeByFields) || val.mergeByFields.length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["mergeByFields"],
            message: 'combineBy "combineByFields" requires a non-empty mergeByFields array',
          });
        }
      }
      if (val.mode === "chooseBranch" && val.useDataOfInput >= val.numberInputs) {
        ctx.addIssue({
          code: "custom",
          path: ["useDataOfInput"],
          message: `useDataOfInput (${val.useDataOfInput}) must be less than numberInputs (${val.numberInputs})`,
        });
      }
    }),

  async execute(ctx) {
    const { mode, combineBy, mergeByFields, joinMode, useDataOfInput, numberInputs, options } = ctx.params;
    const ports = ctx.getInputPorts();
    const wiredEntries = [];
    for (let portIdx = 0; portIdx < ports.length; portIdx += 1) {
      if (Array.isArray(ports[portIdx])) {
        if (portIdx >= numberInputs) {
          throw new FlowValidationError(
            `Connection to "${ctx.nodeId}" uses invalid input port index ${portIdx} (node declares ${numberInputs} input port(s))`,
            {
              code: "FLOW_INVALID_INPUT_PORT",
              nodeId: ctx.nodeId,
              context: { inputPort: portIdx, numberInputs },
            }
          );
        }
        wiredEntries.push({ portIdx, items: ports[portIdx] });
      }
    }
    let resultItems = [];

    if (mode === "append") {
      for (const { portIdx, items: portItems } of wiredEntries) {
        for (let itemIdx = 0; itemIdx < portItems.length; itemIdx += 1) {
          const item = portItems[itemIdx];
          assertOutputCap(resultItems.length + 1, ctx.nodeId);
          resultItems.push({
            json: cloneSafeJson(item?.json, ctx.nodeId),
            pairedItem: { item: itemIdx, input: portIdx },
          });
        }
      }
    } else if (mode === "chooseBranch") {
      const chosen = Array.isArray(ports[useDataOfInput]) ? ports[useDataOfInput] : [];
      assertOutputCap(chosen.length, ctx.nodeId);
      resultItems = chosen.map((item, itemIdx) => ({
        json: cloneSafeJson(item?.json, ctx.nodeId),
        pairedItem: { item: itemIdx, input: useDataOfInput },
      }));
    } else if (mode === "combine") {
      if (combineBy === "combineByPosition") {
        if (wiredEntries.length > 0) {
          const lengths = wiredEntries.map((e) => e.items.length);
          const count = options.includeUnpaired ? Math.max(...lengths) : Math.min(...lengths);
          assertOutputCap(count, ctx.nodeId);
          for (let i = 0; i < count; i += 1) {
            const objs = [];
            const pairedRefs = [];
            for (const { portIdx, items: portItems } of wiredEntries) {
              if (i < portItems.length) {
                pairedRefs.push({ item: i, input: portIdx });
                if (isPlainObject(portItems[i]?.json)) {
                  objs.push(portItems[i].json);
                }
              }
            }
            resultItems.push({
              json: mergeJsonObjects(objs, options.clashHandling, ctx.nodeId),
              pairedItem: pairedRefs,
            });
          }
        }
      } else if (combineBy === "combineAll") {
        if (wiredEntries.length > 0 && !wiredEntries.some((e) => e.items.length === 0)) {
          let totalCombinations = 1;
          for (const { items: portItems } of wiredEntries) {
            totalCombinations *= portItems.length;
            assertOutputCap(totalCombinations, ctx.nodeId);
          }

          const safePortEntries = wiredEntries.map(({ portIdx, items: portItems }) =>
            portItems.map((item, itemIdx) => ({
              obj: cloneSafeJson(item?.json, ctx.nodeId),
              ref: { item: itemIdx, input: portIdx },
            }))
          );
          let combos = [{ objs: [], refs: [] }];
          for (const entries of safePortEntries) {
            const next = [];
            for (const prefix of combos) {
              for (const entry of entries) {
                next.push({
                  objs: [...prefix.objs, entry.obj],
                  refs: [...prefix.refs, entry.ref],
                });
              }
            }
            combos = next;
          }
          for (const combo of combos) {
            resultItems.push({
              json: mergePreSanitizedObjects(combo.objs, options.clashHandling),
              pairedItem: combo.refs,
            });
          }
        }
      } else if (combineBy === "combineByFields") {
        const rawInput1 = Array.isArray(ports[0]) ? ports[0] : [];
        const rawInput2 = Array.isArray(ports[1]) ? ports[1] : [];
        const matchedInput2Indices = new Set();

        // Pre-validate & compile field paths even when inputs are empty so forbidden keys & depth limits always fail closed
        const pathOpts = { disableDotNotation: options.disableDotNotation, nodeId: ctx.nodeId, label: "core.merge" };
        const compiledPairs = mergeByFields.map((pair) => ({
          seg1: parseFieldPath(pair.field1, pathOpts),
          seg2: parseFieldPath(pair.field2, pathOpts),
        }));

        const input1 = rawInput1.map((item) => cloneSafeJson(item?.json, ctx.nodeId));
        const input2 = rawInput2.map((item) => cloneSafeJson(item?.json, ctx.nodeId));

        const isPairMatch = (json1, json2) =>
          compiledPairs.every((pair) => {
            const v1 = getByPath(json1, pair.seg1);
            const v2 = getByPath(json2, pair.seg2);
            return fieldValuesMatch(v1, v2, options.fuzzyCompare);
          });

        if (joinMode === "enrichInput2") {
          for (let j = 0; j < input2.length; j += 1) {
            const json2 = input2[j];
            let found = false;
            for (let i = 0; i < input1.length; i += 1) {
              const json1 = input1[i];
              if (isPairMatch(json1, json2)) {
                found = true;
                assertOutputCap(resultItems.length + 1, ctx.nodeId);
                resultItems.push({
                  json: mergePreSanitizedObjects([json1, json2], options.clashHandling),
                  pairedItem: [
                    { item: i, input: 0 },
                    { item: j, input: 1 },
                  ],
                });
              }
            }
            if (!found) {
              assertOutputCap(resultItems.length + 1, ctx.nodeId);
              resultItems.push({
                json: structuredClone(json2),
                pairedItem: { item: j, input: 1 },
              });
            }
          }
        } else {
          for (let i = 0; i < input1.length; i += 1) {
            const json1 = input1[i];
            let found = false;
            for (let j = 0; j < input2.length; j += 1) {
              const json2 = input2[j];
              if (isPairMatch(json1, json2)) {
                found = true;
                matchedInput2Indices.add(j);
                if (joinMode !== "keepNonMatches") {
                  assertOutputCap(resultItems.length + 1, ctx.nodeId);
                  resultItems.push({
                    json: mergePreSanitizedObjects([json1, json2], options.clashHandling),
                    pairedItem: [
                      { item: i, input: 0 },
                      { item: j, input: 1 },
                    ],
                  });
                }
              }
            }
            if (
              !found &&
              (joinMode === "enrichInput1" || joinMode === "keepEverything" || joinMode === "keepNonMatches")
            ) {
              assertOutputCap(resultItems.length + 1, ctx.nodeId);
              resultItems.push({
                json: structuredClone(json1),
                pairedItem: { item: i, input: 0 },
              });
            }
          }

          if (joinMode === "keepEverything" || joinMode === "keepNonMatches") {
            for (let j = 0; j < input2.length; j += 1) {
              if (!matchedInput2Indices.has(j)) {
                assertOutputCap(resultItems.length + 1, ctx.nodeId);
                resultItems.push({
                  json: structuredClone(input2[j]),
                  pairedItem: { item: j, input: 1 },
                });
              }
            }
          }
        }
      }
    }

    return {
      outputs: [resultItems],
    };
  },
};

export default mergeNode;
