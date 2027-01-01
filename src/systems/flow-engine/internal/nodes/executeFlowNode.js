/**
 * Built-in Execute Sub-workflow Public Base Node (`core.execute_flow@1`, visibility: "public").
 *
 * Pure n8n-aligned Execute Sub-workflow node under Rule R21 (imports ONLY `#shared`,
 * `../schema/flowSchema.js`, `../errors.js`, and `./subflowParamUtils.js`; delegates
 * execution exclusively via `ctx.subflow.run`):
 *   - `source: "database"` (saved workflow preloaded via `workflowId`) or `"parameter"` (inline `workflowJson`).
 *   - `mode: "once"` (run once with all incoming items or explicit `workflowInputs`) or `"each"` (per item).
 *   - `workflowInputs` (optional plain object with full expression support; omitted = n8n "Accept all data").
 *   - Intentionally omits `defaultTimeoutMs` so AI/media sub-flows inherit parent budget & child timeoutSeconds.
 */
import { z } from "#shared";
import { MAX_SUBFLOW_OUTPUT_ITEMS } from "../schema/flowSchema.js";
import { FORBIDDEN_PROTOTYPE_KEYS } from "../schema/objectUtils.js";
import { FlowExecutionError, FlowValidationError } from "../errors.js";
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

export { MAX_WORKFLOW_JSON_BYTES, MAX_WORKFLOW_INPUTS_DEPTH };

const ALLOWED_PARAM_KEYS = new Set([
  "source",
  "workflowId",
  "workflowJson",
  "mode",
  "workflowInputs",
  "timeoutMs",
]);

const ExecuteFlowParamsSchema = z
  .object({
    source: z.enum(["database", "parameter"]).default("database"),
    workflowId: z.string().optional(),
    workflowJson: z.union([PlainObjectSchema, z.string()]).optional(),
    mode: z.enum(["once", "each"]).default("once"),
    workflowInputs: PlainObjectSchema.optional(),
    timeoutMs: z.number().finite().positive().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    validateSubflowSourceParams(data, ctx);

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

export const executeFlowNode = Object.freeze({
  description: {
    name: "core.execute_flow",
    version: 1,
    visibility: "public",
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
        default: "once",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "once", label: "Run once with all items" },
          { value: "each", label: "Run once for each item" },
        ],
      },
      {
        key: "workflowInputs",
        type: "json",
        displayName: "Workflow Inputs",
        required: false,
        supportsExpressions: true,
      },
    ],
  },
  usesSubflow: true,
  rawParamKeys: Object.freeze(["workflowJson"]),
  literalEnumParams: Object.freeze({
    source: Object.freeze(["database", "parameter"]),
    mode: Object.freeze(["once", "each"]),
  }),
  skipOnEmptyItems: true,
  maxOutputItems: MAX_SUBFLOW_OUTPUT_ITEMS,
  isPerItem: (node) => node?.params?.mode === "each",
  mapBatchInputsParam: "workflowInputs",
  validateMappedBatchInput(value, nodeId) {
    return sanitizeWorkflowInputs(value, nodeId);
  },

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
      if (!ALLOWED_PARAM_KEYS.has(ownKey)) {
        throw new FlowValidationError(`Node "${nodeId}" has unknown parameter "${ownKey}"`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
          context: { key: ownKey },
        });
      }
    }

    const mode = rawParams.mode ?? "once";
    if (mode !== "once" && mode !== "each") {
      throw new FlowValidationError(`Node "${nodeId}" parameter "mode" must be "once" or "each"`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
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
      return { kind: "branch", outputs: [[]] };
    }

    const target =
      ctx.params.source === "parameter"
        ? { workflowJson: parseAndValidateWorkflowJson(ctx.params.workflowJson, ctx.nodeId) }
        : { workflowId: ctx.params.workflowId.trim() };

    let childItems;
    if (ctx.params.workflowInputs !== undefined) {
      const sanitizedInputs = sanitizeWorkflowInputs(ctx.params.workflowInputs, ctx.nodeId);
      childItems = await ctx.subflow.run({ ...target, input: sanitizedInputs });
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

    if (safeItems.length === 0) {
      return { kind: "branch", outputs: [[]] };
    }
    return { kind: "output", outputs: [safeItems] };
  },
});
