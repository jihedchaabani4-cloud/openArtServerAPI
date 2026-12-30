/**
 * Built-in Conditional Branching Public Base Node (`core.if@1`, visibility: "public").
 *
 * Pure n8n-style If node under Rule R21 (imports ONLY `#shared` and `./conditionUtils.js`):
 *   - Evaluates 1..50 `conditions` combined via `combinator` (`"and"` | `"or"`) and `options`
 *     (`caseSensitive`, `typeValidation`).
 *   - Allows missing/undefined expression paths (`allowMissingExpressionValues: true`) so
 *     `exists`, `notExists`, `empty`, `notEmpty`, and optional-field checks evaluate cleanly.
 *   - Passes the incoming item through unchanged to output port `0` (`true`) or port `1` (`false`),
 *     causing `FlowExecutor` to skip all downstream nodes on the inactive branch.
 */
import { z } from "#shared";
import {
  ConditionOptionsSchema,
  ConditionRuleSchema,
  MAX_CONDITIONS_PER_RULE,
  evaluateConditionGroup,
} from "./conditionUtils.js";

export const DEFAULT_IF_TIMEOUT_MS = 5_000;

export const ifNode = {
  defaultTimeoutMs: DEFAULT_IF_TIMEOUT_MS,
  allowMissingExpressionValues: true,
  runPerItem: true,

  description: {
    name: "core.if",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "If",
    category: "core",
    summary:
      "Routes incoming items unchanged to output 0 (true) or output 1 (false) based on one or more conditions combined with AND/OR.",
    capabilities: ["core.if"],
    defaultTimeoutMs: DEFAULT_IF_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [
      { key: "true", type: "main", displayName: "True" },
      { key: "false", type: "main", displayName: "False" },
    ],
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
        outputs: [[], []],
      };
    }
    const { conditions, combinator, options } = ctx.params;
    const matched = evaluateConditionGroup({ conditions, combinator, options });
    const passItems = [...incoming];

    return {
      kind: "branch",
      outputs: matched ? [passItems, []] : [[], passItems],
    };
  },
};

export default ifNode;
