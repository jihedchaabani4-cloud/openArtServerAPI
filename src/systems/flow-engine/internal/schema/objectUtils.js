/**
 * Canonical pure object, prototype-safety, sanitization, and dot-path helpers for `flow-engine`.
 *
 * Strictly pure acyclic leaf under Rule R14 & Rule R21 (imports ONLY `#shared` and `../errors.js`).
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

const HAS_OWN = Object.prototype.hasOwnProperty;

export const FORBIDDEN_PROTOTYPE_KEYS = Object.freeze(
  new Set([
    "__proto__",
    "constructor",
    "prototype",
    "__defineGetter__",
    "__lookupGetter__",
    "__defineSetter__",
    "__lookupSetter__",
  ])
);

export const MAX_OBJECT_DEPTH = 20;
export const MAX_DOT_DEPTH = 10;

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export const PlainObjectSchema = z.custom(isPlainObject, {
  message: "Expected a plain JSON object",
});

export function setOwnProp(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

export function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return value;
}

export function assertSafeKey(
  key,
  { nodeId = null, label = "node", code = "FLOW_NODE_PARAMS_INVALID", keyLabel = "field key" } = {}
) {
  if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
    throw new FlowValidationError(`Forbidden ${keyLabel} "${key}" in ${label}`, {
      code,
      nodeId,
      context: { key },
    });
  }
}

function inspectForbiddenKeyOrDepth(
  value,
  { maxDepth = null, plainOnly = false, shallow = false } = {},
  depth = 0,
  stack = new Set(),
  completed = new Map()
) {
  if (value !== null && typeof value === "object" && stack.has(value)) {
    if (plainOnly) {
      return { ok: false, message: "contains a circular reference", key: null };
    }
    if (maxDepth !== null && depth > maxDepth) {
      return { ok: false, message: `exceeds maximum nesting depth of ${maxDepth}`, key: null };
    }
    return { ok: true, height: 0, sawCycle: true };
  }
  if (maxDepth !== null && depth > maxDepth) {
    return { ok: false, message: `exceeds maximum nesting depth of ${maxDepth}`, key: null };
  }
  if (value === null || typeof value !== "object") {
    return { ok: true, height: 0, sawCycle: false };
  }
  if (completed.has(value)) {
    const cachedHeight = completed.get(value);
    if (maxDepth !== null && depth + cachedHeight > maxDepth) {
      return { ok: false, message: `exceeds maximum nesting depth of ${maxDepth}`, key: null };
    }
    return { ok: true, height: cachedHeight, sawCycle: false };
  }
  stack.add(value);

  try {
    if (plainOnly && !Array.isArray(value) && !isPlainObject(value)) {
      return { ok: false, message: "must contain only plain JSON objects and primitives", key: null };
    }
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_PROTOTYPE_KEYS.has(ownKey)) {
        return { ok: false, message: `contains forbidden prototype key "${ownKey}"`, key: ownKey };
      }
    }
    if (shallow) return { ok: true, height: 0, sawCycle: false };

    let maxHeight = 0;
    let sawCycle = false;

    if (Array.isArray(value)) {
      for (const item of value) {
        const res = inspectForbiddenKeyOrDepth(item, { maxDepth, plainOnly }, depth + 1, stack, completed);
        if (!res.ok) return res;
        if (res.sawCycle) sawCycle = true;
        if (1 + res.height > maxHeight) maxHeight = 1 + res.height;
      }
    } else if (isPlainObject(value)) {
      for (const ownKey of Object.getOwnPropertyNames(value)) {
        const res = inspectForbiddenKeyOrDepth(value[ownKey], { maxDepth, plainOnly }, depth + 1, stack, completed);
        if (!res.ok) return res;
        if (res.sawCycle) sawCycle = true;
        if (1 + res.height > maxHeight) maxHeight = 1 + res.height;
      }
    }

    if (!sawCycle) {
      completed.set(value, maxHeight);
    }
    return { ok: true, height: maxHeight, sawCycle };
  } finally {
    stack.delete(value);
  }
}

export function findForbiddenKeyOrDepth(value, opts = {}) {
  const res = inspectForbiddenKeyOrDepth(value, opts);
  return res.ok ? null : res.message;
}

export function assertNoForbiddenKeys(
  value,
  {
    nodeId = null,
    label = "parameter",
    maxDepth = null,
    plainOnly = false,
    shallow = false,
    code = "FLOW_NODE_PARAMS_INVALID",
    context = null,
  } = {}
) {
  const res = inspectForbiddenKeyOrDepth(value, { maxDepth, plainOnly, shallow });
  if (!res.ok) {
    const mergedContext = {
      ...(context || {}),
      ...(res.key ? { key: res.key } : {}),
    };
    throw new FlowValidationError(`${label} ${res.message}`, {
      code,
      nodeId,
      ...(Object.keys(mergedContext).length > 0 ? { context: mergedContext } : {}),
    });
  }
}

export function sanitizeValueRecursive(
  value,
  { nodeId = null, label = "node", maxDepth = MAX_OBJECT_DEPTH, plainJsonOnly = false } = {},
  depth = 0
) {
  if (depth > maxDepth) {
    throw new FlowValidationError(`${label} exceeds maximum nesting depth (${maxDepth})`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
  const opts = { nodeId, label, maxDepth, plainJsonOnly };
  const keyOpts = { nodeId, label, keyLabel: plainJsonOnly ? "key" : "field key" };

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValueRecursive(item, opts, depth + 1));
  }
  if (isPlainObject(value)) {
    for (const ownKey of Object.getOwnPropertyNames(value)) assertSafeKey(ownKey, keyOpts);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      assertSafeKey(k, keyOpts);
      setOwnProp(out, k, sanitizeValueRecursive(v, opts, depth + 1));
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    if (plainJsonOnly) {
      throw new FlowValidationError(`${label} must contain only plain JSON values`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    for (const ownKey of Object.getOwnPropertyNames(value)) assertSafeKey(ownKey, keyOpts);
    try {
      return structuredClone(value);
    } catch {
      throw new FlowValidationError(`${label} value is not cloneable`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
  }
  if (plainJsonOnly && (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint")) {
    throw new FlowValidationError(`${label} must contain only JSON-serializable values`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
  return value;
}

export function parseFieldPath(
  rawPath,
  { disableDotNotation = false, maxDotDepth = MAX_DOT_DEPTH, nodeId = null, label = "node" } = {}
) {
  if (disableDotNotation) {
    assertSafeKey(rawPath, { nodeId, label });
    return [rawPath];
  }
  const segments = rawPath.split(".");
  if (segments.length > maxDotDepth) {
    throw new FlowValidationError(
      `Field path "${rawPath}" exceeds maximum dot-notation depth (${maxDotDepth})`,
      { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
    );
  }
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new FlowValidationError(`Invalid dot-notation field path "${rawPath}" in ${label}`, {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
    assertSafeKey(seg, { nodeId, label });
  }
  return segments;
}

export function getByPath(
  obj,
  segments,
  { allowArrays = false, allowNonPlain = false, notFound = undefined } = {}
) {
  let cursor = obj;
  for (const seg of segments) {
    if (cursor === null || cursor === undefined || typeof cursor !== "object") return notFound;
    if (Array.isArray(cursor)) {
      if (!allowArrays) return notFound;
      if (!/^(?:0|[1-9]\d*)$/.test(seg)) return notFound;
      const idx = Number(seg);
      if (idx >= cursor.length || !HAS_OWN.call(cursor, idx)) return notFound;
      cursor = cursor[idx];
      continue;
    }
    if ((!allowNonPlain && !isPlainObject(cursor)) || !HAS_OWN.call(cursor, seg)) return notFound;
    cursor = cursor[seg];
  }
  return cursor;
}

export function setByPath(target, segments, value) {
  if (segments.length === 0) return;
  let cursor = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    const existing = HAS_OWN.call(cursor, seg) ? cursor[seg] : undefined;
    if (isPlainObject(existing)) {
      cursor = existing;
    } else {
      const next = {};
      setOwnProp(cursor, seg, next);
      cursor = next;
    }
  }
  setOwnProp(cursor, segments[segments.length - 1], value);
}

export function deleteByPath(target, segments, { allowNonPlain = false } = {}) {
  if (segments.length === 0) return;
  let cursor = target;
  const ok = (v) => v !== null && v !== undefined && typeof v === "object" && (allowNonPlain || isPlainObject(v));
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (!ok(cursor) || !HAS_OWN.call(cursor, segments[i])) return;
    cursor = cursor[segments[i]];
  }
  if (!ok(cursor)) return;
  const leaf = segments[segments.length - 1];
  const desc = Object.getOwnPropertyDescriptor(cursor, leaf);
  if (desc && desc.configurable) Reflect.deleteProperty(cursor, leaf);
}
