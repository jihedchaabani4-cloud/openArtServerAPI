/**
 * Built-in Execute Sub-workflow Base Node (`core.execute_flow@1`).
 *
 * Pure n8n-aligned Execute Sub-workflow node under Rule R21 (imports ONLY `#shared`,
 * `../schema/flowSchema.js`, `../schema/objectUtils.js`, `../errors.js`, and
 * `./subflowParamUtils.js`; delegates execution exclusively via `ctx.subflow.run`):
 *   - `source: "database"` (saved workflow preloaded via `workflowId`) or `"parameter"` (inline `workflowJson`).
 *   - `mode: "once"` (run once with all incoming items or explicit `workflowInputs`) or `"each"` (per item).
 *   - `workflowInputs` (optional plain object with full expression support; omitted = n8n "Accept all data").
 *   - Intentionally omits `defaultTimeoutMs` so AI/media sub-flows inherit parent budget & child timeoutSeconds.
 */
import { z } from "#shared";
import { MAX_SUBFLOW_OUTPUT_ITEMS } from "../schema/flowSchema.js";
import { PlainObjectSchema, findForbiddenKeyOrDepth, isPlainObject } from "../schema/objectUtils.js";
import { FlowExecutionError, FlowValidationError } from "../errors.js";
import {
  MAX_WORKFLOW_INPUTS_DEPTH,
  exprOr,
  isExprString,
  parseAndValidateWorkflowJson,
  refineSubflowSource,
  sanitizeWorkflowInputs,
  validateStaticSubflowNode,
} from "./subflowParamUtils.js";

function makeExecuteFlowParamsSchema({ allowExpressions }) {
  const timeoutSchema = z.number().finite().positive();

  return z
    .object({
      source: z.enum(["database", "parameter"]).default("database"),
      workflowId: z.string().optional(),
      workflowJson: z.union([PlainObjectSchema, z.string()]).optional(),
      mode: z.enum(["once", "each"]).default("once"),
      workflowInputs: (allowExpressions ? exprOr(PlainObjectSchema) : PlainObjectSchema).optional(),
      timeoutMs: (allowExpressions ? exprOr(timeoutSchema) : timeoutSchema).optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      if (!allowExpressions) {
        refineSubflowSource(data, ctx);
      }

      if (data.workflowInputs !== undefined && !isExprString(data.workflowInputs)) {
        const inputsErr = findForbiddenKeyOrDepth(data.workflowInputs, { maxDepth: MAX_WORKFLOW_INPUTS_DEPTH });
        if (inputsErr) {
          ctx.addIssue({ code: "custom", path: ["workflowInputs"], message: `workflowInputs ${inputsErr}` });
        }
      }
    });
}

const ExecuteFlowParamsSchema = makeExecuteFlowParamsSchema({ allowExpressions: false });
const StaticExecuteFlowParamsSchema = makeExecuteFlowParamsSchema({ allowExpressions: true });

export const executeFlowNode = Object.freeze({
  description: {
    name: "core.execute_flow",
    version: 1,
    layer: "base",
    displayName: "Execute Sub-workflow",
    category: "core",
    summary: "Execute a saved or inline sub-workflow in an isolated child runtime.",
    capabilities: ["core.execute_flow"],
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
        default: "once",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "once", label: "Run once with all items" },
          { value: "each", label: "Run once for each item" },
        ],
      },
      { key: "workflowInputs", type: "json", displayName: "Workflow Inputs", required: false, supportsExpressions: true },
    ],
  },
  executionMode: (node) => (node?.params?.mode === "each" ? "perItem" : "batch"),
  rawParamKeys: Object.freeze(["workflowJson"]),
  literalEnumParams: Object.freeze({
    source: Object.freeze(["database", "parameter"]),
    mode: Object.freeze(["once", "each"]),
  }),
  maxOutputItems: MAX_SUBFLOW_OUTPUT_ITEMS,

  subflowRefExtractor(node) {
    return validateStaticSubflowNode(node?.params ?? {}, StaticExecuteFlowParamsSchema, node?.id ?? null).refs;
  },

  paramsSchema: ExecuteFlowParamsSchema,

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
      return { outputs: [[]] };
    }

    const target =
      ctx.params.source === "parameter"
        ? { workflowJson: parseAndValidateWorkflowJson(ctx.params.workflowJson, ctx.nodeId) }
        : { workflowId: ctx.params.workflowId.trim() };

    let childItems;
    if (ctx.params.workflowInputs !== undefined) {
      const sanitizedFirst = sanitizeWorkflowInputs(ctx.params.workflowInputs, ctx.nodeId);
      if (ctx.params.mode === "once" && incoming.length > 1) {
        const mappedItems = [{ json: sanitizedFirst }];
        for (let i = 1; i < incoming.length; i += 1) {
          const evaluated = ctx.evaluateParam("workflowInputs", i);
          if (!isPlainObject(evaluated)) {
            throw new FlowValidationError(
              `Invalid parameters for node "${ctx.nodeId}": workflowInputs must resolve to a plain JSON object`,
              { code: "FLOW_NODE_PARAMS_INVALID", nodeId: ctx.nodeId }
            );
          }
          mappedItems.push({ json: sanitizeWorkflowInputs(evaluated, ctx.nodeId) });
        }
        childItems = await ctx.subflow.run({ ...target, items: mappedItems });
      } else {
        childItems = await ctx.subflow.run({ ...target, input: sanitizedFirst });
      }
    } else {
      childItems = await ctx.subflow.run({ ...target, items: incoming });
    }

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

    return { outputs: [safeItems] };
  },
});
