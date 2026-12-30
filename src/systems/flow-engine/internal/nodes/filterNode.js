/**
 * Built-in Filter Public Base Node (`core.filter@1`, visibility: "public").
 *
 * Pure n8n v2.3-style Filter node under Rule R21 (imports ONLY `#shared` and `./conditionUtils.js`):
 *   - Evaluates 1..50 `conditions` per item (`runPerItem: true`) combined via `combinator`
 *     (`"and"` | `"or"`) and `options` (`caseSensitive`, `typeValidation`).
 *   - Allows missing/undefined expression paths (`allowMissingExpressionValues: true`) so
 *     `exists`, `notExists`, `empty`, `notEmpty`, and optional-field checks evaluate cleanly.
 *   - Emits matching items unchanged on the single `main` ("Kept") output port and drops
 *     non-matching items; when all items are dropped (or upstream emits 0 items), emits `[]`
 *     with `kind: "branch"` so downstream nodes skip cleanly (unless `alwaysOutputData: true`).
 */
import { z } from "#shared";
import {
  ConditionOptionsSchema,
  ConditionRuleSchema,
  MAX_CONDITIONS_PER_RULE,
  evaluateConditionGroup,
} from "./conditionUtils.js";

export const DEFAULT_FILTER_TIMEOUT_MS = 5_000;

export const filterNode = {
  defaultTimeoutMs: DEFAULT_FILTER_TIMEOUT_MS,
  allowMissingExpressionValues: true,
  runPerItem: true,

  description: {
    name: "core.filter",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Filter",
    category: "core",
    summary:
      "Keeps only incoming items matching one or more conditions combined with AND/OR, dropping non-matching items unchanged (n8n Filter v2.3).",
    capabilities: ["core.filter"],
    defaultTimeoutMs: DEFAULT_FILTER_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Kept" }],
    properties: [
      {
        key: "conditions",
        displayName: "Conditions",
        type: "json",
        supportsExpressions: true,
        required: true,
      },
      {
        key: "combinator",
        displayName: "Combine",
        type: "options",
        default: "and",
        options: [
          { value: "and", label: "AND (All match)" },
          { value: "or", label: "OR (Any match)" },
        ],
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
      conditions: z
        .array(ConditionRuleSchema)
        .min(1, "conditions must contain at least one condition")
        .max(MAX_CONDITIONS_PER_RULE, `conditions must contain at most ${MAX_CONDITIONS_PER_RULE} rules`),
      combinator: z.enum(["and", "or"]).default("and"),
      options: ConditionOptionsSchema,
      timeoutMs: z.number().positive().optional(),
    })
    .strict(),

  async execute(ctx) {
    const incoming = ctx.getInputItems();
    if (incoming.length === 0) {
      return {
        kind: "branch",
        outputs: [[]],
      };
    }

    const { conditions, combinator, options } = ctx.params;
    const matched = evaluateConditionGroup({ conditions, combinator, options });

    return {
      kind: "branch",
      outputs: [matched ? [...incoming] : []],
    };
  },
};

export default filterNode;
