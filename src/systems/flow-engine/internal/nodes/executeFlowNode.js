/**
 * Built-in Execute Sub-workflow Public Base Node (`core.execute_flow@1`, visibility: "public").
 *
 * Pure n8n-aligned Execute Sub-workflow node under Rule R21 (imports ONLY `#shared`,
 * `../schema/flowSchema.js`, and `../errors.js`; delegates execution exclusively via `ctx.subflow.run`):
 *   - `source: "database"` (saved workflow preloaded via `workflowId`) or `"parameter"` (inline `workflowJson`).
 *   - `mode: "once"` (run once with all incoming items or explicit `workflowInputs`) or `"each"` (per item).
 *   - `workflowInputs` (optional plain object with full expression support; omitted = n8n "Accept all data").
 *   - Intentionally omits `defaultTimeoutMs` so AI/media sub-flows inherit parent budget & child timeoutSeconds.
 */
import { z } from "#shared";
import {
  FORBIDDEN_PROTOTYPE_KEYS,
  MAX_FLOW_ID_LENGTH,
  MAX_SUBFLOW_OUTPUT_ITEMS,
} from "../schema/flowSchema.js";
import { FlowExecutionError, FlowValidationError } from "../errors.js";

export const MAX_WORKFLOW_JSON_BYTES = 256 * 1024;
export const MAX_WORKFLOW_INPUTS_DEPTH = 20;

const ALLOWED_PARAM_KEYS = new Set([
  "source",
  "workflowId",
  "workflowJson",
  "mode",
  "workflowInputs",
  "timeoutMs",
]);

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwnProp(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function assertNoForbiddenKeysRecursive(
  value,
  nodeId,
  { maxDepth = null, depth = 0, visited = new Set(), label = "parameter" } = {}
) {
  if (maxDepth !== null && depth > maxDepth) {
    throw new FlowValidationError(`${label} exceeds maximum nesting depth of ${maxDepth}`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (visited.has(value)) {
    return;
  }
  visited.add(value);

  for (const ownKey of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(ownKey)) {
      throw new FlowValidationError(`Forbidden prototype key "${ownKey}" in ${label}`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
        context: { key: ownKey },
      });
    }
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenKeysRecursive(item, nodeId, {
        maxDepth,
        depth: depth + 1,
        visited,
        label,
      });
    }
  } else if (isPlainObject(value)) {
    for (const child of Object.values(value)) {
      assertNoForbiddenKeysRecursive(child, nodeId, {
        maxDepth,
        depth: depth + 1,
        visited,
        label,
      });
    }
  }
}

function hasForbiddenKeysOrExcessDepth(value, { maxDepth = null, depth = 0, visited = new Set() } = {}) {
  if (maxDepth !== null && depth > maxDepth) {
    return `exceeds maximum nesting depth of ${maxDepth}`;
  }
  if (value === null || typeof value !== "object") {
    return null;
  }
  if (visited.has(value)) {
    return null;
  }
  visited.add(value);

  for (const ownKey of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(ownKey)) {
      return `contains forbidden prototype key "${ownKey}"`;
    }
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const err = hasForbiddenKeysOrExcessDepth(item, { maxDepth, depth: depth + 1, visited });
      if (err) return err;
    }
  } else if (isPlainObject(value)) {
    for (const child of Object.values(value)) {
      const err = hasForbiddenKeysOrExcessDepth(child, { maxDepth, depth: depth + 1, visited });
      if (err) return err;
    }
  }
  return null;
}

function parseAndValidateWorkflowJson(rawWorkflowJson, nodeId) {
  let candidate = rawWorkflowJson;
  if (typeof rawWorkflowJson === "string") {
    const byteLen = Buffer.byteLength(rawWorkflowJson, "utf8");
    if (byteLen > MAX_WORKFLOW_JSON_BYTES) {
      throw new FlowValidationError(
        `workflowJson exceeds maximum allowed size of ${MAX_WORKFLOW_JSON_BYTES} UTF-8 bytes`,
        {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
          context: { maxBytes: MAX_WORKFLOW_JSON_BYTES, actualBytes: byteLen },
        }
      );
    }
    try {
      candidate = JSON.parse(rawWorkflowJson);
    } catch (err) {
      throw new FlowValidationError("workflowJson must be a valid JSON object string", {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
        cause: err,
      });
    }
  }

  if (!isPlainObject(candidate)) {
    throw new FlowValidationError("workflowJson must be a plain FlowDocument object or JSON object string", {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }

  // Run prototype-key check OUTSIDE JSON.parse's try/catch so security errors are never masked.
  assertNoForbiddenKeysRecursive(candidate, nodeId, { label: "workflowJson" });
  return candidate;
}

function sanitizeWorkflowInputs(value, nodeId, depth = 0) {
  if (depth > MAX_WORKFLOW_INPUTS_DEPTH) {
    throw new FlowValidationError(
      `workflowInputs exceeds maximum nesting depth of ${MAX_WORKFLOW_INPUTS_DEPTH}`,
      {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      }
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeWorkflowInputs(item, nodeId, depth + 1));
  }
  if (isPlainObject(value)) {
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_PROTOTYPE_KEYS.has(ownKey)) {
        throw new FlowValidationError(`Forbidden prototype key "${ownKey}" in workflowInputs`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
          context: { key: ownKey },
        });
      }
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      setOwnProp(out, k, sanitizeWorkflowInputs(v, nodeId, depth + 1));
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_PROTOTYPE_KEYS.has(ownKey)) {
        throw new FlowValidationError(`Forbidden prototype key "${ownKey}" in workflowInputs`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
          context: { key: ownKey },
        });
      }
    }
    try {
      return structuredClone(value);
    } catch {
      throw new FlowValidationError("workflowInputs contains a non-cloneable value", {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
  }
  return value;
}

const PlainObjectSchema = z.custom(isPlainObject, {
  message: "Expected a plain JSON object",
});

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
    if (data.source === "database") {
      if (data.workflowJson !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["workflowJson"],
          message: 'workflowJson must not be provided when source is "database"',
        });
      }
      if (typeof data.workflowId !== "string") {
        ctx.addIssue({
          code: "custom",
          path: ["workflowId"],
          message: 'workflowId is required when source is "database"',
        });
      } else {
        if (data.workflowId.includes("{{") || data.workflowId.includes("}}")) {
          ctx.addIssue({
            code: "custom",
            path: ["workflowId"],
            message: "workflowId must be a static literal without expressions",
          });
        }
        const trimmed = data.workflowId.trim();
        if (trimmed.length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["workflowId"],
            message: "workflowId must not be empty",
          });
        } else if (trimmed.length > MAX_FLOW_ID_LENGTH) {
          ctx.addIssue({
            code: "custom",
            path: ["workflowId"],
            message: `workflowId must not exceed ${MAX_FLOW_ID_LENGTH} characters`,
          });
        } else if (FORBIDDEN_PROTOTYPE_KEYS.has(trimmed)) {
          ctx.addIssue({
            code: "custom",
            path: ["workflowId"],
            message: `workflowId must not use forbidden prototype key "${trimmed}"`,
          });
        }
      }
    } else if (data.source === "parameter") {
      if (data.workflowId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["workflowId"],
          message: 'workflowId must not be provided when source is "parameter"',
        });
      }
      if (data.workflowJson === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["workflowJson"],
          message: 'workflowJson is required when source is "parameter"',
        });
      } else {
        let candidate = data.workflowJson;
        if (typeof data.workflowJson === "string") {
          const byteLen = Buffer.byteLength(data.workflowJson, "utf8");
          if (byteLen > MAX_WORKFLOW_JSON_BYTES) {
            ctx.addIssue({
              code: "custom",
              path: ["workflowJson"],
              message: `workflowJson exceeds maximum allowed size of ${MAX_WORKFLOW_JSON_BYTES} UTF-8 bytes`,
            });
            candidate = null;
          } else {
            try {
              candidate = JSON.parse(data.workflowJson);
            } catch {
              ctx.addIssue({
                code: "custom",
                path: ["workflowJson"],
                message: "workflowJson must be a valid JSON object string",
              });
              candidate = null;
            }
          }
        }
        if (candidate !== null) {
          if (!isPlainObject(candidate)) {
            ctx.addIssue({
              code: "custom",
              path: ["workflowJson"],
              message: "workflowJson must be a plain FlowDocument object",
            });
          } else {
            const protoErr = hasForbiddenKeysOrExcessDepth(candidate);
            if (protoErr) {
              ctx.addIssue({
                code: "custom",
                path: ["workflowJson"],
                message: `workflowJson ${protoErr}`,
              });
            }
          }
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

    const source = rawParams.source ?? "database";
    if (source !== "database" && source !== "parameter") {
      throw new FlowValidationError(`Node "${nodeId}" parameter "source" must be "database" or "parameter"`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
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

    if (source === "database") {
      if (rawParams.workflowJson !== undefined) {
        throw new FlowValidationError(
          `Node "${nodeId}" must not provide workflowJson when source is "database"`,
          {
            code: "FLOW_NODE_PARAMS_INVALID",
            nodeId,
          }
        );
      }
      if (
        typeof rawParams.workflowId === "string" &&
        (rawParams.workflowId.includes("{{") || rawParams.workflowId.includes("}}"))
      ) {
        throw new FlowValidationError(
          `Node "${nodeId}" parameter "workflowId" must be a static literal; expressions are not allowed`,
          {
            code: "FLOW_SUBFLOW_ID_EXPRESSION_FORBIDDEN",
            nodeId,
          }
        );
      }
      if (typeof rawParams.workflowId !== "string") {
        throw new FlowValidationError(
          `Node "${nodeId}" parameter "workflowId" is required when source is "database"`,
          {
            code: "FLOW_NODE_PARAMS_INVALID",
            nodeId,
          }
        );
      }
      const trimmedId = rawParams.workflowId.trim();
      if (
        trimmedId.length === 0 ||
        trimmedId.length > MAX_FLOW_ID_LENGTH ||
        FORBIDDEN_PROTOTYPE_KEYS.has(trimmedId)
      ) {
        throw new FlowValidationError(
          `Node "${nodeId}" parameter "workflowId" must be a valid non-empty string up to ${MAX_FLOW_ID_LENGTH} characters`,
          {
            code: "FLOW_NODE_PARAMS_INVALID",
            nodeId,
          }
        );
      }
      return [{ kind: "id", workflowId: trimmedId }];
    }

    // source === "parameter"
    if (rawParams.workflowId !== undefined) {
      throw new FlowValidationError(
        `Node "${nodeId}" must not provide workflowId when source is "parameter"`,
        {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
        }
      );
    }
    if (rawParams.workflowJson === undefined) {
      throw new FlowValidationError(
        `Node "${nodeId}" parameter "workflowJson" is required when source is "parameter"`,
        {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
        }
      );
    }
    const parsedWorkflowObj = parseAndValidateWorkflowJson(rawParams.workflowJson, nodeId);
    return [{ kind: "inline", flow: parsedWorkflowObj }];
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
