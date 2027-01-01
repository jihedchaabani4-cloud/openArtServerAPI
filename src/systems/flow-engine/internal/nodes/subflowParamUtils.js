/**
 * Pure shared parameter validation, JSON parsing, and prototype-safety utilities
 * for sub-flow nodes (`core.execute_flow@1`, `core.loop@1`) under Rule R21.
 *
 * Imports ONLY `../schema/flowSchema.js`, `../schema/objectUtils.js`, and `../errors.js`.
 */
import { MAX_FLOW_ID_LENGTH } from "../schema/flowSchema.js";
import {
  FORBIDDEN_PROTOTYPE_KEYS,
  MAX_OBJECT_DEPTH,
  PlainObjectSchema,
  assertNoForbiddenKeys,
  findForbiddenKeyOrDepth,
  isPlainObject,
  sanitizeValueRecursive,
  setOwnProp,
} from "../schema/objectUtils.js";
import { FlowValidationError } from "../errors.js";

export { PlainObjectSchema, isPlainObject, setOwnProp };
export const MAX_WORKFLOW_JSON_BYTES = 256 * 1024;
export const MAX_WORKFLOW_INPUTS_DEPTH = MAX_OBJECT_DEPTH;

export function assertNoForbiddenKeysRecursive(
  value,
  nodeId,
  { maxDepth = null, label = "parameter" } = {}
) {
  assertNoForbiddenKeys(value, { nodeId, label, maxDepth });
}

export function hasForbiddenKeysOrExcessDepth(value, { maxDepth = null } = {}) {
  return findForbiddenKeyOrDepth(value, { maxDepth });
}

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

export function sanitizeWorkflowInputs(value, nodeId) {
  return sanitizeValueRecursive(value, {
    nodeId,
    label: "workflowInputs",
    maxDepth: MAX_WORKFLOW_INPUTS_DEPTH,
  });
}

export function validateSubflowSourceParams(data, ctx) {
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
}

export function extractStaticSubflowTarget(rawParams, nodeId) {
  const source = rawParams.source ?? "database";
  if (source !== "database" && source !== "parameter") {
    throw new FlowValidationError(`Node "${nodeId}" parameter "source" must be "database" or "parameter"`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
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
}
