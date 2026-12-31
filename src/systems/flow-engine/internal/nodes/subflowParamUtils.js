/**
 * Pure shared parameter validation, JSON parsing, and prototype-safety utilities
 * for sub-flow nodes (`core.execute_flow@1`, `core.loop@1`) under Rule R21.
 *
 * Imports ONLY `#shared`, `../schema/flowSchema.js`, and `../errors.js`.
 */
import { z } from "#shared";
import { FORBIDDEN_PROTOTYPE_KEYS, MAX_FLOW_ID_LENGTH } from "../schema/flowSchema.js";
import { FlowValidationError } from "../errors.js";

export const MAX_WORKFLOW_JSON_BYTES = 256 * 1024;
export const MAX_WORKFLOW_INPUTS_DEPTH = 20;

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function setOwnProp(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export const PlainObjectSchema = z.custom(isPlainObject, {
  message: "Expected a plain JSON object",
});

/**
 * Recursively scans values for forbidden prototype keys (via `Object.getOwnPropertyNames`)
 * and optional maximum nesting depth.
 *
 * When `maxDepth !== null`, uses ancestor-stack backtracking (`finally { visited.delete(value) }`)
 * so in-memory shared DAG sub-objects are checked along every path; when `maxDepth === null`,
 * marks objects visited globally for O(N) cycle-safe prototype scanning.
 */
export function assertNoForbiddenKeysRecursive(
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

  try {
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
  } finally {
    if (maxDepth !== null) {
      visited.delete(value);
    }
  }
}

export function hasForbiddenKeysOrExcessDepth(value, { maxDepth = null, depth = 0, visited = new Set() } = {}) {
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

  try {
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
  } finally {
    if (maxDepth !== null) {
      visited.delete(value);
    }
  }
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

export function sanitizeWorkflowInputs(value, nodeId, depth = 0) {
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
