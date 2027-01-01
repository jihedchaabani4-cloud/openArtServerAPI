/**
 * Pure shared parameter validation, JSON parsing, and prototype-safety utilities
 * for sub-flow nodes (`core.execute_flow@1`, `core.loop@1`) under Rule R21.
 *
 * Imports ONLY `#shared`, `../schema/flowSchema.js`, `../schema/objectUtils.js`, and `../errors.js`.
 */
import { z } from "#shared";
import { MAX_FLOW_ID_LENGTH } from "../schema/flowSchema.js";
import {
  FORBIDDEN_PROTOTYPE_KEYS,
  MAX_OBJECT_DEPTH,
  assertNoForbiddenKeys,
  isPlainObject,
  sanitizeValueRecursive,
} from "../schema/objectUtils.js";
import { FlowValidationError } from "../errors.js";

export const MAX_WORKFLOW_JSON_BYTES = 256 * 1024;
export const MAX_WORKFLOW_INPUTS_DEPTH = MAX_OBJECT_DEPTH;

export const isExprString = (v) => typeof v === "string" && v.includes("{{");
export const exprOr = (schema) =>
  z.union([z.string().refine(isExprString, "Expected an expression string or valid value"), schema]);

export function parseAndValidateWorkflowJson(rawWorkflowJson, nodeId) {
  let candidate = rawWorkflowJson;
  if (typeof rawWorkflowJson === "string") {
    const byteLen = Buffer.byteLength(rawWorkflowJson, "utf8");
    if (byteLen > MAX_WORKFLOW_JSON_BYTES) {
      throw new FlowValidationError(
        `workflowJson exceeds maximum allowed size of ${MAX_WORKFLOW_JSON_BYTES} UTF-8 bytes`,
        {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId,
          context: { path: ["workflowJson"], maxBytes: MAX_WORKFLOW_JSON_BYTES, actualBytes: byteLen },
        }
      );
    }
    try {
      candidate = JSON.parse(rawWorkflowJson);
    } catch (err) {
      throw new FlowValidationError("workflowJson must be a valid JSON object string", {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
        context: { path: ["workflowJson"] },
        cause: err,
      });
    }
  }

  if (!isPlainObject(candidate)) {
    throw new FlowValidationError("workflowJson must be a plain FlowDocument object or JSON object string", {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
      context: { path: ["workflowJson"] },
    });
  }

  // Run prototype-key check OUTSIDE JSON.parse's try/catch so security errors are never masked.
  assertNoForbiddenKeys(candidate, {
    nodeId,
    label: "workflowJson",
    context: { path: ["workflowJson"] },
  });
  return candidate;
}

export function sanitizeWorkflowInputs(value, nodeId) {
  return sanitizeValueRecursive(value, {
    nodeId,
    label: "workflowInputs",
    maxDepth: MAX_WORKFLOW_INPUTS_DEPTH,
  });
}

export function validateSubflowSource(rawParams, nodeId = null) {
  const source = rawParams?.source ?? "database";
  if (source !== "database" && source !== "parameter") {
    throw new FlowValidationError('parameter "source" must be "database" or "parameter"', {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
      context: { path: ["source"] },
    });
  }

  if (source === "database") {
    if (rawParams.workflowJson !== undefined) {
      throw new FlowValidationError('workflowJson must not be provided when source is "database"', {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
        context: { path: ["workflowJson"] },
      });
    }
    if (
      typeof rawParams.workflowId === "string" &&
      (rawParams.workflowId.includes("{{") || rawParams.workflowId.includes("}}"))
    ) {
      throw new FlowValidationError("workflowId must be a static literal; expressions are not allowed", {
        code: "FLOW_SUBFLOW_ID_EXPRESSION_FORBIDDEN",
        nodeId,
        context: { path: ["workflowId"] },
      });
    }
    if (typeof rawParams.workflowId !== "string") {
      throw new FlowValidationError('workflowId is required when source is "database"', {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
        context: { path: ["workflowId"] },
      });
    }
    const trimmedId = rawParams.workflowId.trim();
    if (trimmedId.length === 0 || trimmedId.length > MAX_FLOW_ID_LENGTH || FORBIDDEN_PROTOTYPE_KEYS.has(trimmedId)) {
      throw new FlowValidationError(
        `workflowId must be a valid non-empty string up to ${MAX_FLOW_ID_LENGTH} characters`,
        { code: "FLOW_NODE_PARAMS_INVALID", nodeId, context: { path: ["workflowId"] } }
      );
    }
    return [{ kind: "id", workflowId: trimmedId }];
  }

  // source === "parameter"
  if (rawParams.workflowId !== undefined) {
    throw new FlowValidationError('workflowId must not be provided when source is "parameter"', {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
      context: { path: ["workflowId"] },
    });
  }
  if (rawParams.workflowJson === undefined) {
    throw new FlowValidationError('workflowJson is required when source is "parameter"', {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
      context: { path: ["workflowJson"] },
    });
  }
  const parsedWorkflowObj = parseAndValidateWorkflowJson(rawParams.workflowJson, nodeId);
  return [{ kind: "inline", flow: parsedWorkflowObj }];
}

export function refineSubflowSource(data, ctx) {
  try {
    validateSubflowSource(data, null);
  } catch (err) {
    if (err instanceof FlowValidationError) {
      ctx.addIssue({
        code: "custom",
        path: err.context?.path || ["source"],
        message: err.message,
      });
    } else {
      throw err;
    }
  }
}

export function validateStaticSubflowNode(rawParams, staticSchema, nodeId) {
  if (!isPlainObject(rawParams)) {
    throw new FlowValidationError(`Node "${nodeId}" params must be a plain object`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
  // Scan all own keys (including nested conditions/options/inputs) BEFORE Zod can strip `__proto__`.
  assertNoForbiddenKeys(rawParams, { nodeId, label: `Node "${nodeId}" params` });

  // Validate source/workflowId FIRST so expression workflowId always throws FLOW_SUBFLOW_ID_EXPRESSION_FORBIDDEN.
  const refs = validateSubflowSource(rawParams, nodeId);

  const parsed = staticSchema.safeParse(rawParams);
  if (!parsed.success) {
    const first = parsed.error?.issues?.[0];
    throw new FlowValidationError(
      `Invalid parameters for node "${nodeId}": ${first?.message || "validation failed"}`,
      { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
    );
  }

  return { data: parsed.data, refs };
}
