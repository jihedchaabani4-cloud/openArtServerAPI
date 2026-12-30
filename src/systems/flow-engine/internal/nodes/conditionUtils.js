/**
 * Pure, ReDoS-free condition evaluator shared by conditional branching nodes (`core.if@1`, `core.switch@1`).
 *
 * Strictly pure under Rule R21 (imports ONLY `#shared`).
 * Mirrors n8n v2 If/Switch semantics (`leftValue`, `operator`, `rightValue`, `combinator`, `options.caseSensitive`,
 * `options.typeValidation`) plus `in` / `notIn` list membership operators.
 */
import { z } from "#shared";

export const MAX_CONDITIONS_PER_RULE = 50;

export const CONDITION_OPERATORS = Object.freeze([
  "equals",
  "notEquals",
  "exists",
  "notExists",
  "empty",
  "notEmpty",
  "contains",
  "notContains",
  "startsWith",
  "endsWith",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "notIn",
]);

export const ConditionRuleSchema = z
  .object({
    leftValue: z.unknown(),
    operator: z.enum(CONDITION_OPERATORS),
    rightValue: z.unknown().optional(),
  })
  .strict();

export const ConditionOptionsSchema = z
  .object({
    caseSensitive: z.boolean().default(true),
    typeValidation: z.enum(["strict", "loose"]).default("strict"),
  })
  .strict()
  .default({ caseSensitive: true, typeValidation: "strict" });

function isPlainObject(val) {
  if (val === null || typeof val !== "object" || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isEmptyValue(val) {
  if (val === null || val === undefined) return true;
  if (typeof val === "string") return val.trim().length === 0;
  if (Array.isArray(val)) return val.length === 0;
  if (val instanceof Date) return Number.isNaN(val.getTime());
  if (val instanceof Map || val instanceof Set) return val.size === 0;
  if (val instanceof RegExp) return false;
  if (isPlainObject(val)) return Object.keys(val).length === 0;
  return false;
}

function toFiniteNumber(val, loose) {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (loose && typeof val === "string" && val.trim().length > 0) {
    const n = Number(val.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toStringComparable(val, { caseSensitive, loose }) {
  let str;
  if (typeof val === "string") {
    str = val;
  } else if (loose && val !== null && val !== undefined && typeof val !== "object") {
    str = String(val);
  } else {
    return null;
  }
  return caseSensitive ? str : str.toLowerCase();
}

function valuesEqual(left, right, { caseSensitive, loose }) {
  if (
    (typeof left === "number" && !Number.isFinite(left)) ||
    (typeof right === "number" && !Number.isFinite(right))
  ) {
    return loose ? false : left === right;
  }

  if (!loose) {
    if (typeof left === "string" && typeof right === "string") {
      return caseSensitive ? left === right : left.toLowerCase() === right.toLowerCase();
    }
    return left === right;
  }

  // Loose mode: safe scalar coercion without JavaScript's quirky `"" == 0` or `false == ""`
  if (left === null || left === undefined || right === null || right === undefined) {
    return (left === null || left === undefined) && (right === null || right === undefined);
  }
  if (typeof left === "boolean" || typeof right === "boolean") {
    const toBool = (v) => {
      if (typeof v === "boolean") return v;
      if (typeof v === "string") {
        const lower = v.trim().toLowerCase();
        if (lower === "true" || lower === "1") return true;
        if (lower === "false" || lower === "0") return false;
      }
      if (v === 1) return true;
      if (v === 0) return false;
      return null;
    };
    const lb = toBool(left);
    const rb = toBool(right);
    return lb !== null && rb !== null && lb === rb;
  }
  const ln = toFiniteNumber(left, true);
  const rn = toFiniteNumber(right, true);
  if (ln !== null && rn !== null) {
    return ln === rn;
  }
  if (typeof left !== "object" && typeof right !== "object") {
    const ls = String(left);
    const rs = String(right);
    return caseSensitive ? ls === rs : ls.toLowerCase() === rs.toLowerCase();
  }
  return left === right;
}

export function evaluateCondition(rule, options = {}) {
  const caseSensitive = options.caseSensitive !== false;
  const loose = options.typeValidation === "loose";
  const { leftValue, operator, rightValue } = rule;

  switch (operator) {
    case "exists":
      return leftValue !== null && leftValue !== undefined;
    case "notExists":
      return leftValue === null || leftValue === undefined;
    case "empty":
      return isEmptyValue(leftValue);
    case "notEmpty":
      return !isEmptyValue(leftValue);
    case "equals":
      return valuesEqual(leftValue, rightValue, { caseSensitive, loose });
    case "notEquals":
      return !valuesEqual(leftValue, rightValue, { caseSensitive, loose });
    case "contains": {
      if (Array.isArray(leftValue)) {
        return leftValue.some((item) => valuesEqual(item, rightValue, { caseSensitive, loose }));
      }
      const ls = toStringComparable(leftValue, { caseSensitive, loose });
      const rs = toStringComparable(rightValue, { caseSensitive, loose });
      return ls !== null && rs !== null && ls.includes(rs);
    }
    case "notContains": {
      if (leftValue === null || leftValue === undefined) {
        return true;
      }
      if (Array.isArray(leftValue)) {
        return !leftValue.some((item) => valuesEqual(item, rightValue, { caseSensitive, loose }));
      }
      const ls = toStringComparable(leftValue, { caseSensitive, loose });
      const rs = toStringComparable(rightValue, { caseSensitive, loose });
      return ls !== null && rs !== null && !ls.includes(rs);
    }
    case "startsWith": {
      const ls = toStringComparable(leftValue, { caseSensitive, loose });
      const rs = toStringComparable(rightValue, { caseSensitive, loose });
      return ls !== null && rs !== null && ls.startsWith(rs);
    }
    case "endsWith": {
      const ls = toStringComparable(leftValue, { caseSensitive, loose });
      const rs = toStringComparable(rightValue, { caseSensitive, loose });
      return ls !== null && rs !== null && ls.endsWith(rs);
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const ln = toFiniteNumber(leftValue, loose);
      const rn = toFiniteNumber(rightValue, loose);
      if (ln === null || rn === null) return false;
      if (operator === "gt") return ln > rn;
      if (operator === "gte") return ln >= rn;
      if (operator === "lt") return ln < rn;
      return ln <= rn;
    }
    case "in":
      return Array.isArray(rightValue) && rightValue.some((item) => valuesEqual(leftValue, item, { caseSensitive, loose }));
    case "notIn":
      return Array.isArray(rightValue) && !rightValue.some((item) => valuesEqual(leftValue, item, { caseSensitive, loose }));
    default:
      return false;
  }
}

export function evaluateConditionGroup({ conditions, combinator = "and", options = {} }) {
  if (!Array.isArray(conditions) || conditions.length === 0) {
    return false;
  }
  if (combinator === "or") {
    return conditions.some((rule) => evaluateCondition(rule, options));
  }
  return conditions.every((rule) => evaluateCondition(rule, options));
}
