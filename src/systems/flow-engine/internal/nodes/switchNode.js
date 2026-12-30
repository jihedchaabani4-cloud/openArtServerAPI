/**
 * Built-in Multi-Output Conditional Routing Public Base Node (`core.switch@1`, visibility: "public").
 *
 * Pure n8n v3-style Switch node under Rule R21 (imports ONLY `#shared` and `./conditionUtils.js`):
 *   - Evaluates 1..20 ordered `rules`, each containing 1..50 `conditions` combined via `combinator` (`"and"` | `"or"`).
 *   - Rule `i` routes to output port `i` (`0..rules.length - 1`), passing incoming items through unchanged.
 *   - Supports n8n v3 `options`:
 *       - `fallbackOutput`: `"none"` (default: unmatched items stop) | `"extra"` (adds final port at index `rules.length`).
 *       - `allMatchingOutputs`: `false` (default: first-match wins) | `true` (routes to every matching output port).
 *       - `caseSensitive`: `true` (default) | `false`.
 *       - `typeValidation`: `"strict"` (default) | `"loose"`.
 */
import { z } from "#shared";
import {
  ConditionRuleSchema,
  MAX_CONDITIONS_PER_RULE,
  evaluateConditionGroup,
} from "./conditionUtils.js";

export const DEFAULT_SWITCH_TIMEOUT_MS = 5_000;
export const MAX_SWITCH_RULES = 20;

const SwitchRuleSchema = z
  .object({
    outputKey: z.string().trim().min(1).max(64).optional(),
    conditions: z
      .array(ConditionRuleSchema)
      .min(1, "Each switch rule must contain at least one condition")
      .max(
        MAX_CONDITIONS_PER_RULE,
        `Each switch rule must contain at most ${MAX_CONDITIONS_PER_RULE} conditions`
      ),
    combinator: z.enum(["and", "or"]).default("and"),
  })
  .strict();

const SwitchOptionsSchema = z
  .object({
    fallbackOutput: z.enum(["none", "extra"]).default("none"),
    allMatchingOutputs: z.boolean().default(false),
    caseSensitive: z.boolean().default(true),
    typeValidation: z.enum(["strict", "loose"]).default("strict"),
  })
  .strict()
  .default({
    fallbackOutput: "none",
    allMatchingOutputs: false,
    caseSensitive: true,
    typeValidation: "strict",
  });

export const switchNode = {
  defaultTimeoutMs: DEFAULT_SWITCH_TIMEOUT_MS,
  allowMissingExpressionValues: true,
  runPerItem: true,

  description: {
    name: "core.switch",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Switch",
    category: "core",
    summary:
      "Routes incoming items unchanged to one or more numbered outputs (0..N-1, plus optional extra fallback port) based on ordered condition rules.",
    capabilities: ["core.switch"],
    defaultTimeoutMs: DEFAULT_SWITCH_TIMEOUT_MS,
    dynamicOutputs: true,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [
      { key: "rule", type: "main", displayName: "Rule Output (0..N-1)" },
      { key: "fallback", type: "main", displayName: "Fallback (Optional)" },
    ],
    properties: [
      {
        key: "rules",
        displayName: "Routing Rules",
        type: "json",
        supportsExpressions: true,
        required: true,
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
      rules: z
        .array(SwitchRuleSchema)
        .min(1, "rules must contain at least one routing rule")
        .max(MAX_SWITCH_RULES, `rules must contain at most ${MAX_SWITCH_RULES} routing rules`),
      options: SwitchOptionsSchema,
      timeoutMs: z.number().positive().optional(),
    })
    .strict(),

  async execute(ctx) {
    const { rules, options } = ctx.params;
    const incoming = ctx.getInputItems();
    const hasExtraFallback = options.fallbackOutput === "extra";
    const totalPorts = rules.length + (hasExtraFallback ? 1 : 0);
    const outputs = Array.from({ length: totalPorts }, () => []);

    if (incoming.length === 0) {
      return {
        kind: "branch",
        outputs,
      };
    }

    const passItems = [...incoming];

    const conditionOptions = {
      caseSensitive: options.caseSensitive,
      typeValidation: options.typeValidation,
    };

    let anyMatched = false;
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      const matched = evaluateConditionGroup({
        conditions: rule.conditions,
        combinator: rule.combinator,
        options: conditionOptions,
      });

      if (matched) {
        outputs[i] = options.allMatchingOutputs ? structuredClone(passItems) : [...passItems];
        anyMatched = true;
        if (!options.allMatchingOutputs) {
          break;
        }
      }
    }

    if (!anyMatched && hasExtraFallback) {
      outputs[rules.length] = [...passItems];
    }

    return {
      kind: "branch",
      outputs,
    };
  },
};

export default switchNode;
