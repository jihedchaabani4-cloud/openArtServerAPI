/**
 * Built-in Bounded Sub-Flow Loop Base Node (`core.loop@1`).
 *
 * Pure DAG-safe bounded loop node under Rule R21 (imports ONLY `#shared`,
 * `../schema/flowSchema.js`, `../schema/objectUtils.js`, `../schema/expressionResolver.js`,
 * `../errors.js`, `./conditionUtils.js`, and `./subflowParamUtils.js`; delegates execution
 * exclusively via `ctx.subflow.run`):
 *   - Supports `mode: "count" | "while" | "until"` over a saved (`workflowId`) or
 *     inline (`workflowJson`) Sub-Flow body, preserving DAG-only top-level graphs.
 *   - Feeds each iteration's output JSON forward into the next iteration's input state.
 *   - Evaluates live `conditions` per iteration against `$json` (current state),
 *     `$trigger` (initial state), `$itemIndex` (iteration index), and `ctx.now()` (`$now`/`$today`)
 *     with `allowMissingValues: true`.
 *   - Bounded by `maxIterations` (`1..50`, default `10`), `MAX_SUBFLOW_OUTPUT_ITEMS` (`1_000`),
 *     parent shared 200-step budget, and monotonic run deadline (no `defaultTimeoutMs`).
 */
import { z } from "#shared";
import { MAX_SUBFLOW_OUTPUT_ITEMS } from "../schema/flowSchema.js";
import {
  PlainObjectSchema,
  findForbiddenKeyOrDepth,
  isPlainObject,
} from "../schema/objectUtils.js";
import { collectParamExpressions, resolveNodeParams } from "../schema/expressionResolver.js";
import { FlowExecutionError, FlowValidationError } from "../errors.js";
import {
  ConditionOptionsSchema,
  ConditionRuleSchema,
  MAX_CONDITIONS_PER_RULE,
  evaluateConditionGroup,
} from "./conditionUtils.js";
import {
  MAX_WORKFLOW_INPUTS_DEPTH,
  MAX_WORKFLOW_JSON_BYTES,
  exprOr,
  isExprString,
  parseAndValidateWorkflowJson,
  refineSubflowSource,
  sanitizeWorkflowInputs,
  validateStaticSubflowNode,
} from "./subflowParamUtils.js";

export const DEFAULT_LOOP_MAX_ITERATIONS = 10;
export const MAX_LOOP_ITERATIONS = 50;
export { MAX_WORKFLOW_JSON_BYTES, MAX_WORKFLOW_INPUTS_DEPTH };

const ConditionsArraySchema = z
  .array(ConditionRuleSchema)
  .min(1, "conditions must contain at least one rule")
  .max(MAX_CONDITIONS_PER_RULE, `conditions must contain at most ${MAX_CONDITIONS_PER_RULE} rules`);

function makeLoopParamsSchema({ allowExpressions }) {
  const countSchema = z.number().int().min(0);
  const timeoutSchema = z.number().finite().positive();

  return z
    .object({
      source: z.enum(["database", "parameter"]).default("database"),
      workflowId: z.string().optional(),
      workflowJson: z.union([PlainObjectSchema, z.string()]).optional(),
      mode: z.enum(["count", "while", "until"]).default("count"),
      count: (allowExpressions ? exprOr(countSchema) : countSchema).optional(),
      conditions: ConditionsArraySchema.optional(),
      combinator: z.enum(["and", "or"]).default("and"),
      options: ConditionOptionsSchema,
      maxIterations: z
        .number()
        .int()
        .min(1)
        .max(MAX_LOOP_ITERATIONS)
        .default(DEFAULT_LOOP_MAX_ITERATIONS),
      outputMode: z.enum(["last", "all"]).default("last"),
      onMaxIterations: z.enum(["return", "error"]).default("return"),
      workflowInputs: (allowExpressions ? exprOr(PlainObjectSchema) : PlainObjectSchema).optional(),
      timeoutMs: (allowExpressions ? exprOr(timeoutSchema) : timeoutSchema).optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      if (!allowExpressions) {
        refineSubflowSource(data, ctx);
      }

      if (data.mode === "count") {
        if (data.conditions !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["conditions"],
            message: 'conditions must not be provided when mode is "count"',
          });
        }
        if (data.count === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["count"],
            message: 'count is required when mode is "count"',
          });
        } else if (!isExprString(data.count) && data.count > data.maxIterations) {
          ctx.addIssue({
            code: "custom",
            path: ["count"],
            message: `count (${data.count}) must not exceed maxIterations (${data.maxIterations})`,
          });
        }
      } else {
        if (data.count !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["count"],
            message: `count must not be provided when mode is "${data.mode}"`,
          });
        }
        if (data.conditions === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["conditions"],
            message: `conditions are required when mode is "${data.mode}"`,
          });
        } else {
          const condErr = findForbiddenKeyOrDepth(data.conditions, { maxDepth: MAX_WORKFLOW_INPUTS_DEPTH });
          if (condErr) {
            ctx.addIssue({ code: "custom", path: ["conditions"], message: `conditions ${condErr}` });
          }
        }
      }

      if (data.workflowInputs !== undefined && !isExprString(data.workflowInputs)) {
        const inputsErr = findForbiddenKeyOrDepth(data.workflowInputs, { maxDepth: MAX_WORKFLOW_INPUTS_DEPTH });
        if (inputsErr) {
          ctx.addIssue({ code: "custom", path: ["workflowInputs"], message: `workflowInputs ${inputsErr}` });
        }
      }
    });
}

const LoopParamsSchema = makeLoopParamsSchema({ allowExpressions: false });
const StaticLoopParamsSchema = makeLoopParamsSchema({ allowExpressions: true });

export const loopNode = Object.freeze({
  description: {
    name: "core.loop",
    version: 1,
    layer: "base",
    displayName: "Loop",
    category: "core",
    summary:
      "Repeats a saved or inline Sub-Flow with carry-over state in count, while, or until mode while keeping graphs strictly DAG-safe.",
    capabilities: ["core.loop"],
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Output" }],
    properties: [
      {
        key: "source",
        type: "options",
        displayName: "Source",
        default: "database",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "database", label: "Saved Workflow (Database)" },
          { value: "parameter", label: "Inline Workflow JSON (Parameter)" },
        ],
      },
      { key: "workflowId", type: "string", displayName: "Workflow ID", required: false, supportsExpressions: false },
      { key: "workflowJson", type: "json", displayName: "Workflow JSON", required: false, supportsExpressions: false },
      {
        key: "mode",
        type: "options",
        displayName: "Mode",
        default: "count",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "count", label: "Count (Fixed iterations)" },
          { value: "while", label: "While (Condition true before iteration)" },
          { value: "until", label: "Until (Condition true after iteration)" },
        ],
      },
      { key: "count", type: "number", displayName: "Count", required: false, supportsExpressions: true },
      { key: "conditions", type: "json", displayName: "Conditions", required: false, supportsExpressions: true },
      {
        key: "combinator",
        type: "options",
        displayName: "Combine",
        default: "and",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "and", label: "AND (All match)" },
          { value: "or", label: "OR (Any match)" },
        ],
      },
      { key: "options", type: "json", displayName: "Condition Options", required: false, supportsExpressions: false },
      {
        key: "maxIterations",
        type: "number",
        displayName: "Max Iterations",
        default: DEFAULT_LOOP_MAX_ITERATIONS,
        required: false,
        supportsExpressions: false,
      },
      {
        key: "outputMode",
        type: "options",
        displayName: "Output Mode",
        default: "last",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "last", label: "Last Iteration Output" },
          { value: "all", label: "All Iterations Output" },
        ],
      },
      {
        key: "onMaxIterations",
        type: "options",
        displayName: "On Max Iterations",
        default: "return",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "return", label: "Return Current Output" },
          { value: "error", label: "Throw FLOW_LOOP_MAX_ITERATIONS Error" },
        ],
      },
      { key: "workflowInputs", type: "json", displayName: "Initial Workflow Inputs", required: false, supportsExpressions: true },
    ],
  },
  usesSubflow: true,
  runPerItem: true,
  skipOnEmptyItems: true,
  maxOutputItems: MAX_SUBFLOW_OUTPUT_ITEMS,
  rawParamKeys: Object.freeze(["workflowJson", "conditions"]),
  literalEnumParams: Object.freeze({
    source: Object.freeze(["database", "parameter"]),
    mode: Object.freeze(["count", "while", "until"]),
    outputMode: Object.freeze(["last", "all"]),
    onMaxIterations: Object.freeze(["return", "error"]),
    combinator: Object.freeze(["and", "or"]),
  }),

  subflowRefExtractor(node) {
    const nodeId = node?.id ?? null;
    const { data, refs } = validateStaticSubflowNode(node?.params ?? {}, StaticLoopParamsSchema, nodeId);
    if (data.conditions) {
      for (const expr of collectParamExpressions(data.conditions, { nodeId })) {
        if (expr.referencedNodeId !== null) {
          throw new FlowValidationError(
            `Loop conditions on node "${nodeId}" cannot reference $node["${expr.referencedNodeId}"]; conditions evaluate against live $json, initial $trigger, and $itemIndex — pass upstream values via workflowInputs`,
            {
              code: "FLOW_NODE_PARAMS_INVALID",
              nodeId,
              context: { referencedNodeId: expr.referencedNodeId, expression: expr.raw },
            }
          );
        }
      }
    }
    return refs;
  },

  paramsSchema: LoopParamsSchema,

  async execute(ctx) {
    if (typeof ctx.subflow?.run !== "function") {
      throw new FlowExecutionError("Subflow execution port is unavailable", {
        code: "FLOW_SUBFLOW_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
        nodeId: ctx.nodeId,
      });
    }

    const incoming = ctx.getInputItems();
    if (incoming.length === 0) {
      return { kind: "branch", outputs: [[]] };
    }

    const target =
      ctx.params.source === "parameter"
        ? { workflowJson: parseAndValidateWorkflowJson(ctx.params.workflowJson, ctx.nodeId) }
        : { workflowId: ctx.params.workflowId.trim() };

    const rawInitial =
      ctx.params.workflowInputs !== undefined
        ? ctx.params.workflowInputs
        : isPlainObject(incoming[0]?.json)
          ? incoming[0].json
          : {};
    const initialState = sanitizeWorkflowInputs(rawInitial, ctx.nodeId);
    let currentState = structuredClone(initialState);

    const evalLoopCondition = (state, iterationIndex) => {
      const resolvedConditions = resolveNodeParams(ctx.params.conditions, {
        json: state,
        trigger: initialState,
        allInputItems: [{ json: state }],
        itemIndex: iterationIndex,
        nowMs: typeof ctx.now === "function" ? ctx.now() : Date.now(),
        runData: null,
        allowMissingValues: true,
        nodeId: ctx.nodeId,
      });
      return evaluateConditionGroup({
        conditions: resolvedConditions,
        combinator: ctx.params.combinator,
        options: ctx.params.options,
      });
    };

    const runOneIteration = async () => {
      if (ctx.signal?.aborted) {
        throw ctx.signal.reason instanceof Error
          ? ctx.signal.reason
          : new FlowExecutionError("Flow run aborted", {
              code: "FLOW_RUN_TIMEOUT",
              kind: "transient",
              statusCode: 504,
              nodeId: ctx.nodeId,
            });
      }
      const childItems = await ctx.subflow.run({ ...target, input: currentState });
      const safeItems = Array.isArray(childItems) ? childItems : [];
      if (safeItems.length > MAX_SUBFLOW_OUTPUT_ITEMS) {
        throw new FlowValidationError(
          `Node "${ctx.nodeId}" exceeded maximum output items limit of ${MAX_SUBFLOW_OUTPUT_ITEMS}`,
          {
            code: "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED",
            nodeId: ctx.nodeId,
            context: { maxOutputItems: MAX_SUBFLOW_OUTPUT_ITEMS, actualCount: safeItems.length },
          }
        );
      }
      return safeItems;
    };

    const allCollected = [];
    const appendCollected = (childItems) => {
      if (ctx.params.outputMode !== "all") return;
      if (allCollected.length + childItems.length > MAX_SUBFLOW_OUTPUT_ITEMS) {
        throw new FlowValidationError(
          `Node "${ctx.nodeId}" exceeded maximum output items limit of ${MAX_SUBFLOW_OUTPUT_ITEMS}`,
          {
            code: "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED",
            nodeId: ctx.nodeId,
            context: {
              maxOutputItems: MAX_SUBFLOW_OUTPUT_ITEMS,
              actualCount: allCollected.length + childItems.length,
            },
          }
        );
      }
      allCollected.push(...childItems);
    };

    let iterationsRun = 0;
    let lastOutputItems = null;
    let stoppedOnEmpty = false;
    let converged = true;

    const stepIteration = async () => {
      const childItems = await runOneIteration();
      if (childItems.length === 0) {
        stoppedOnEmpty = true;
        lastOutputItems = [];
        return false;
      }
      appendCollected(childItems);
      lastOutputItems = childItems;
      const tailJson = childItems[childItems.length - 1]?.json;
      currentState = isPlainObject(tailJson) ? structuredClone(tailJson) : {};
      iterationsRun += 1;
      return true;
    };

    if (ctx.params.mode === "count") {
      for (let i = 0; i < ctx.params.count; i += 1) {
        if (!(await stepIteration())) break;
      }
    } else if (ctx.params.mode === "while") {
      converged = false;
      while (iterationsRun < ctx.params.maxIterations) {
        if (!evalLoopCondition(currentState, iterationsRun)) {
          converged = true;
          break;
        }
        if (!(await stepIteration())) {
          converged = true;
          break;
        }
      }
      if (!converged && !stoppedOnEmpty && !evalLoopCondition(currentState, iterationsRun)) {
        converged = true;
      }
      if (!converged && ctx.params.onMaxIterations === "error") {
        throw new FlowExecutionError("Loop reached maxIterations without condition becoming false", {
          code: "FLOW_LOOP_MAX_ITERATIONS",
          kind: "permanent",
          statusCode: 422,
          nodeId: ctx.nodeId,
          context: { mode: "while", maxIterations: ctx.params.maxIterations, iterationsRun },
        });
      }
    } else {
      // mode === "until"
      converged = false;
      while (iterationsRun < ctx.params.maxIterations) {
        if (!(await stepIteration())) {
          converged = true;
          break;
        }
        if (evalLoopCondition(currentState, iterationsRun - 1)) {
          converged = true;
          break;
        }
      }
      if (!converged && ctx.params.onMaxIterations === "error") {
        throw new FlowExecutionError("Loop reached maxIterations without condition becoming true", {
          code: "FLOW_LOOP_MAX_ITERATIONS",
          kind: "permanent",
          statusCode: 422,
          nodeId: ctx.nodeId,
          context: { mode: "until", maxIterations: ctx.params.maxIterations, iterationsRun },
        });
      }
    }

    if (ctx.params.outputMode === "all") {
      return allCollected.length === 0
        ? { kind: "branch", outputs: [[]] }
        : { kind: "output", outputs: [allCollected] };
    }
    if (stoppedOnEmpty) {
      return { kind: "branch", outputs: [[]] };
    }
    if (iterationsRun === 0) {
      return { kind: "output", outputs: [[{ json: currentState }]] };
    }
    return { kind: "output", outputs: [lastOutputItems] };
  },
});
