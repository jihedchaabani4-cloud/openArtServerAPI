/**
 * Shared safe-object helpers for flow-engine Base Nodes.
 *
 * Strictly pure under Rule R21 (imports ONLY `#shared` and `../errors.js`):
 *   - Blocks prototype-pollution keys (`__proto__`, `constructor`, `prototype`) everywhere.
 *   - Bounds object nesting depth and provides safe own-property definition & recursive sanitization.
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

export const FORBIDDEN_KEYS = Object.freeze(new Set(["__proto__", "constructor", "prototype"]));
export const MAX_OBJECT_DEPTH = 20;

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export const PlainObjectSchema = z.custom((value) => isPlainObject(value), {
  message: "Value must be a plain JSON object",
});

export function setOwnProp(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function assertSafeKey(key, nodeId = null, label = "node") {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new FlowValidationError(`Forbidden field key "${key}" in ${label}`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
}

export function sanitizeValueRecursive(value, { nodeId = null, label = "node", maxDepth = MAX_OBJECT_DEPTH } = {}, depth = 0) {
  if (depth > maxDepth) {
    throw new FlowValidationError(`${label} value exceeds maximum nesting depth (${maxDepth})`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValueRecursive(item, { nodeId, label, maxDepth }, depth + 1));
  }
  if (isPlainObject(value)) {
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      assertSafeKey(ownKey, nodeId, label);
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      assertSafeKey(k, nodeId, label);
      setOwnProp(out, k, sanitizeValueRecursive(v, { nodeId, label, maxDepth }, depth + 1));
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      assertSafeKey(ownKey, nodeId, label);
    }
    try {
      return structuredClone(value);
    } catch {
      throw new FlowValidationError(`${label} value is not cloneable`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
  }
  return value;
}
