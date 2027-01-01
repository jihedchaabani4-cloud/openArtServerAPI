/**
 * Built-in Bounded Sub-Flow Loop Public Base Node (`core.loop@1`, visibility: "public").
 *
 * Pure DAG-safe bounded loop node under Rule R21 (imports ONLY `#shared`,
 * `../schema/flowSchema.js`, `../schema/expressionResolver.js`, `../errors.js`,
 * `./conditionUtils.js`, and `./subflowParamUtils.js`; delegates execution
 * exclusively via `ctx.subflow.run`):
 *   - Supports `mode: "count" | "while" | "until"` over a saved (`workflowId`) or
 *     inline (`workflowJson`) Sub-Flow body, preserving DAG-only top-level graphs.
 *   - Feeds each iteration's output JSON forward into the next iteration's input state.
 *   - Evaluates live `conditions` per iteration against `$json` (current state),
 *     `$trigger` (initial state), and `$itemIndex` (iteration index) with
 *     `allowMissingValues: true`.
 *   - Bounded by `maxIterations` (`1..50`, default `10`), `MAX_SUBFLOW_OUTPUT_ITEMS` (`1_000`),
 *     parent shared 200-step budget, and monotonic run deadline (no `defaultTimeoutMs`).
 */
import { z } from "#shared";
import { MAX_SUBFLOW_OUTPUT_ITEMS } from "../schema/flowSchema.js";
import { FORBIDDEN_PROTOTYPE_KEYS } from "../schema/objectUtils.js";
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
  PlainObjectSchema,
  assertNoForbiddenKeysRecursive,
  extractStaticSubflowTarget,
  hasForbiddenKeysOrExcessDepth,
  isPlainObject,
  parseAndValidateWorkflowJson,
  sanitizeWorkflowInputs,
  validateSubflowSourceParams,
} from "./subflowParamUtils.js";

export const DEFAULT_LOOP_MAX_ITERATIONS = 10;
export const MAX_LOOP_ITERATIONS = 50;
export { MAX_WORKFLOW_JSON_BYTES, MAX_WORKFLOW_INPUTS_DEPTH };

const ALLOWED_LOOP_PARAM_KEYS = new Set([
  "source",
  "workflowId",
  "workflowJson",
  "mode",
  "count",
  "conditions",
  "combinator",
  "options",
  "maxIterations",
  "outputMode",
  "onMaxIterations",
  "workflowInputs",
  "timeoutMs",
]);

const ConditionsArraySchema = z
  .array(ConditionRuleSchema)
  .min(1, "conditions must contain at least one rule")
  .max(MAX_CONDITIONS_PER_RULE, `conditions must contain at most ${MAX_CONDITIONS_PER_RULE} rules`);

const LoopParamsSchema = z
  .object({
    source: z.enum(["database", "parameter"]).default("database"),
    workflowId: z.string().optional(),
    workflowJson: z.union([PlainObjectSchema, z.string()]).optional(),
    mode: z.enum(["count", "while", "until"]).default("count"),
    count: z.number().int().min(0).optional(),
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
    workflowInputs: PlainObjectSchema.optional(),
    timeoutMs: z.number().finite().positive().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    validateSubflowSourceParams(data, ctx);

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
      } else if (data.count > data.maxIterations) {
        ctx.addIssue({
          code: "custom",
          path: ["count"],
          message: `count (${data.count}) must not exceed maxIterations (${data.maxIterations})`,
        });
      }
    } else if (data.mode === "while" || data.mode === "until") {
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
        const condErr = hasForbiddenKeysOrExcessDepth(data.conditions, {
          maxDepth: MAX_WORKFLOW_INPUTS_DEPTH,
        });
        if (condErr) {
          ctx.addIssue({
            code: "custom",
            path: ["conditions"],
            message: `conditions ${condErr}`,
          });
        }
      }
    }

    if (data.workflowInputs !== undefined) {
      const inputsErr = hasForbiddenKeysOrExcessDepth(data.workflowInputs, {
        maxDepth: MAX_WORKFLOW_INPUTS_DEPTH,
      });
      if (inputsErr) {
        ctx.addIssue({
          code: "custom",
          path: ["workflowInputs"],
          message: `workflowInputs ${inputsErr}`,
        });
      }
    }
  });

export const loopNode = Object.freeze({
  description: {
    name: "core.loop",
    version: 1,
    visibility: "public",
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
      {
        key: "workflowId",
        type: "string",
        displayName: "Workflow ID",
        required: false,
        supportsExpressions: false,
      },
      {
        key: "workflowJson",
        type: "json",
        displayName: "Workflow JSON",
        required: false,
        supportsExpressions: false,
      },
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
      {
        key: "count",
        type: "number",
        displayName: "Count",
        required: false,
        supportsExpressions: true,
      },
      {
        key: "conditions",
        type: "json",
        displayName: "Conditions",
        required: false,
        supportsExpressions: true,
      },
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
      {
        key: "options",
        type: "json",
        displayName: "Condition Options",
        required: false,
        supportsExpressions: false,
      },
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
      {
        key: "workflowInputs",
        type: "json",
        displayName: "Initial Workflow Inputs",
        required: false,
        supportsExpressions: true,
      },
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
    const rawParams = node?.params ?? {};

    if (!isPlainObject(rawParams)) {
      throw new FlowValidationError(`Node "${nodeId}" params must be a plain object`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }

    for (const ownKey of Object.getOwnPropertyNames(rawParams)) {
      if (FORBIDDEN_PROTOTYPE_KEYS.has(ownKey)) {
        throw new FlowValidationError(`Node "${nodeId}" params contains forbidden prototype key "${ownKey}"`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
          context: { key: ownKey },
        });
      }
      if (!ALLOWED_LOOP_PARAM_KEYS.has(ownKey)) {
        throw new FlowValidationError(`Node "${nodeId}" has unknown parameter "${ownKey}"`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
          context: { key: ownKey },
        });
      }
    }

    // maxIterations is a static integer bound (1..50); expressions are forbidden.
    let effectiveMaxIterations = DEFAULT_LOOP_MAX_ITERATIONS;
    if (rawParams.maxIterations !== undefined) {
      if (
        typeof rawParams.maxIterations !== "number" ||
        !Number.isInteger(rawParams.maxIterations) ||
        rawParams.maxIterations < 1 ||
        rawParams.maxIterations > MAX_LOOP_ITERATIONS
      ) {
        throw new FlowValidationError(
          `Node "${nodeId}" parameter "maxIterations" must be a static integer between 1 and ${MAX_LOOP_ITERATIONS}`,
          {
            code: "FLOW_NODE_PARAMS_INVALID",
            nodeId,
          }
        );
      }
      effectiveMaxIterations = rawParams.maxIterations;
    }

    if (rawParams.options !== undefined) {
      if (!isPlainObject(rawParams.options)) {
        throw new FlowValidationError(`Node "${nodeId}" parameter "options" must be a plain object`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
        });
      }
      assertNoForbiddenKeysRecursive(rawParams.options, nodeId, {
        maxDepth: MAX_WORKFLOW_INPUTS_DEPTH,
        label: "options",
      });
      const parsedOpts = ConditionOptionsSchema.safeParse(rawParams.options);
      if (!parsedOpts.success) {
        throw new FlowValidationError(`Node "${nodeId}" parameter "options" is invalid`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
        });
      }
    }

    const mode = rawParams.mode ?? "count";
    if (mode !== "count" && mode !== "while" && mode !== "until") {
      throw new FlowValidationError(`Node "${nodeId}" parameter "mode" must be "count", "while", or "until"`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }

    if (mode === "count") {
      if (rawParams.conditions !== undefined) {
        throw new FlowValidationError(`Node "${nodeId}" must not provide conditions when mode is "count"`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
        });
      }
      if (rawParams.count === undefined) {
        throw new FlowValidationError(`Node "${nodeId}" parameter "count" is required when mode is "count"`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
        });
      }
      const isCountExpr = typeof rawParams.count === "string" && rawParams.count.includes("{{");
      if (!isCountExpr) {
        if (
          typeof rawParams.count !== "number" ||
          !Number.isInteger(rawParams.count) ||
          rawParams.count < 0 ||
          rawParams.count > effectiveMaxIterations
        ) {
          throw new FlowValidationError(
            `Node "${nodeId}" parameter "count" must be an integer between 0 and maxIterations (${effectiveMaxIterations})`,
            {
              code: "FLOW_NODE_PARAMS_INVALID",
              nodeId,
            }
          );
        }
      }
    } else {
      // mode === "while" | "until"
      if (rawParams.count !== undefined) {
        throw new FlowValidationError(`Node "${nodeId}" must not provide count when mode is "${mode}"`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
        });
      }
      if (rawParams.conditions === undefined) {
        throw new FlowValidationError(
          `Node "${nodeId}" parameter "conditions" is required when mode is "${mode}"`,
          {
            code: "FLOW_NODE_PARAMS_INVALID",
            nodeId,
          }
        );
      }
      assertNoForbiddenKeysRecursive(rawParams.conditions, nodeId, {
        maxDepth: MAX_WORKFLOW_INPUTS_DEPTH,
        label: "conditions",
      });
      const parsedConditions = ConditionsArraySchema.safeParse(rawParams.conditions);
      if (!parsedConditions.success) {
        const first = parsedConditions.error?.issues?.[0];
        throw new FlowValidationError(
          `Node "${nodeId}" parameter "conditions" is invalid: ${first?.message || "validation failed"}`,
          {
            code: "FLOW_NODE_PARAMS_INVALID",
            nodeId,
          }
        );
      }
      // Statically validate all condition expressions and reject $node["..."] refs.
      const condExpressions = collectParamExpressions(rawParams.conditions, { nodeId });
      for (const expr of condExpressions) {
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

    if (rawParams.workflowInputs !== undefined) {
      const isExprString =
        typeof rawParams.workflowInputs === "string" && rawParams.workflowInputs.includes("{{");
      if (!isExprString) {
        if (!isPlainObject(rawParams.workflowInputs)) {
          throw new FlowValidationError(`Node "${nodeId}" parameter "workflowInputs" must be a plain object`, {
            code: "FLOW_NODE_PARAMS_INVALID",
            nodeId,
          });
        }
        assertNoForbiddenKeysRecursive(rawParams.workflowInputs, nodeId, {
          maxDepth: MAX_WORKFLOW_INPUTS_DEPTH,
          label: "workflowInputs",
        });
      }
    }

    if (rawParams.timeoutMs !== undefined) {
      const isExprString =
        typeof rawParams.timeoutMs === "string" && rawParams.timeoutMs.includes("{{");
      if (
        !isExprString &&
        (typeof rawParams.timeoutMs !== "number" ||
          !Number.isFinite(rawParams.timeoutMs) ||
          rawParams.timeoutMs <= 0)
      ) {
        throw new FlowValidationError(`Node "${nodeId}" parameter "timeoutMs" must be a positive finite number`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
        });
      }
    }

    return extractStaticSubflowTarget(rawParams, nodeId);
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

    if (ctx.params.mode === "count") {
      for (let i = 0; i < ctx.params.count; i += 1) {
        const childItems = await runOneIteration();
        if (childItems.length === 0) {
          stoppedOnEmpty = true;
          lastOutputItems = [];
          break;
        }
        appendCollected(childItems);
        lastOutputItems = childItems;
        const tailJson = childItems[childItems.length - 1]?.json;
        currentState = isPlainObject(tailJson) ? structuredClone(tailJson) : {};
        iterationsRun += 1;
      }
    } else if (ctx.params.mode === "while") {
      converged = false;
      while (iterationsRun < ctx.params.maxIterations) {
        if (!evalLoopCondition(currentState, iterationsRun)) {
          converged = true;
          break;
        }
        const childItems = await runOneIteration();
        if (childItems.length === 0) {
          stoppedOnEmpty = true;
          converged = true;
          lastOutputItems = [];
          break;
        }
        appendCollected(childItems);
        lastOutputItems = childItems;
        const tailJson = childItems[childItems.length - 1]?.json;
        currentState = isPlainObject(tailJson) ? structuredClone(tailJson) : {};
        iterationsRun += 1;
      }
      if (!converged && !stoppedOnEmpty) {
        if (!evalLoopCondition(currentState, iterationsRun)) {
          converged = true;
        }
      }
      if (!converged && ctx.params.onMaxIterations === "error") {
        throw new FlowExecutionError("Loop reached maxIterations without condition becoming false", {
          code: "FLOW_LOOP_MAX_ITERATIONS",
          kind: "permanent",
          statusCode: 422,
          nodeId: ctx.nodeId,
          context: {
            mode: "while",
            maxIterations: ctx.params.maxIterations,
            iterationsRun,
          },
        });
      }
    } else {
      // mode === "until"
      converged = false;
      while (iterationsRun < ctx.params.maxIterations) {
        const childItems = await runOneIteration();
        if (childItems.length === 0) {
          stoppedOnEmpty = true;
          converged = true;
          lastOutputItems = [];
          break;
        }
        appendCollected(childItems);
        lastOutputItems = childItems;
        const tailJson = childItems[childItems.length - 1]?.json;
        currentState = isPlainObject(tailJson) ? structuredClone(tailJson) : {};
        iterationsRun += 1;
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
          context: {
            mode: "until",
            maxIterations: ctx.params.maxIterations,
            iterationsRun,
          },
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
