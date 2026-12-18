/**
 * Pure JSON Schema Draft 2020-12 Mapper
 *
 * Converts a model manifest's canonical input definitions (`canonicalInputs`)
 * and declarative conditional rules (`rules`) into a standard JSON Schema
 * Draft 2020-12 object.
 *
 * Pure module: zero Express, DB, Redis, or provider/binding coupling.
 */

import { getModelSchema } from "./schemaValidator.js";

export const JSON_SCHEMA_DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

export const MEDIA_REFERENCE_FIELDS = Object.freeze([
  "input_image",
  "images",
  "reference_images",
  "last_frame",
  "image_url",
  "mask",
  "input_video",
  "reference_video",
  "reference_videos",
  "audio_url",
  "audio_urls",
  "input_audio",
]);

const MEDIA_REFERENCE_FIELD_SET = new Set(MEDIA_REFERENCE_FIELDS);

const ALLOWED_JSON_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
]);

const INTERNAL_LEAK_RE =
  /\b(wavespeed|higgsfield|runwayml|fal\.ai|fal\.run|fal\.media|fal|vertex|binding\s+"[^"]+"|providerId|providerModelId|bindingId|providerField)\b/gi;

function sanitizeSchemaText(text) {
  if (typeof text !== "string") return "";
  const cleaned = text.replace(INTERNAL_LEAK_RE, "provider").replace(/\s{2,}/g, " ").trim();
  return cleaned;
}

function normalizeJsonType(rawType) {
  if (typeof rawType === "string" && ALLOWED_JSON_TYPES.has(rawType)) {
    return rawType;
  }
  return "string";
}

function coerceValueForType(value, jsonType) {
  if (value === null || value === undefined) return value;

  if (jsonType === "number" || jsonType === "integer") {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed !== "") {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) {
          return parsed;
        }
      }
    }
    return value;
  }

  if (jsonType === "boolean") {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const lowered = value.trim().toLowerCase();
      if (lowered === "true" || lowered === "1") return true;
      if (lowered === "false" || lowered === "0") return false;
    }
    return value;
  }

  return value;
}

function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function mapParameterToProperty(paramName, paramDef = {}) {
  const def = paramDef && typeof paramDef === "object" ? paramDef : {};
  const jsonType = normalizeJsonType(def.type);
  const prop = { type: jsonType };

  const rawEnum = Array.isArray(def.enum)
    ? def.enum
    : Array.isArray(def.values)
      ? def.values
      : null;

  if (rawEnum && rawEnum.length > 0) {
    const coercedEnum = [];
    const seen = new Set();
    for (const item of rawEnum) {
      const coerced = coerceValueForType(item, jsonType);
      const key = `${typeof coerced}:${String(coerced)}`;
      if (!seen.has(key)) {
        seen.add(key);
        coercedEnum.push(coerced);
      }
    }
    prop.enum = coercedEnum;
  }

  if (jsonType === "number" || jsonType === "integer") {
    const minVal = typeof def.minimum === "number" ? def.minimum : def.min;
    const maxVal = typeof def.maximum === "number" ? def.maximum : def.max;
    if (typeof minVal === "number" && Number.isFinite(minVal)) {
      prop.minimum = minVal;
    }
    if (typeof maxVal === "number" && Number.isFinite(maxVal)) {
      prop.maximum = maxVal;
    }
  } else if (jsonType === "array") {
    const minItemsVal = def.minItems !== undefined ? def.minItems : def.min;
    const maxItemsVal = def.maxItems !== undefined ? def.maxItems : def.max;
    if (isNonNegativeInt(minItemsVal)) {
      prop.minItems = minItemsVal;
    }
    if (isNonNegativeInt(maxItemsVal)) {
      prop.maxItems = maxItemsVal;
    }
    if (def.items && typeof def.items === "object" && !Array.isArray(def.items)) {
      prop.items = mapParameterToProperty("", def.items);
    } else if (MEDIA_REFERENCE_FIELD_SET.has(paramName)) {
      prop.items = { type: "string" };
    }
  } else if (jsonType === "string") {
    if (isNonNegativeInt(def.minLength)) {
      prop.minLength = def.minLength;
    }
    if (isNonNegativeInt(def.maxLength)) {
      prop.maxLength = def.maxLength;
    }
  }

  if (def.default !== undefined) {
    prop.default = coerceValueForType(def.default, jsonType);
  }

  if (typeof def.description === "string" && def.description.trim().length > 0) {
    const cleanDesc = sanitizeSchemaText(def.description);
    if (cleanDesc) {
      prop.description = cleanDesc;
    }
  }

  if (MEDIA_REFERENCE_FIELD_SET.has(paramName)) {
    prop["x-openart-resource-types"] = ["asset", "media"];
  }

  return prop;
}

function buildConditionClause(condition, paramTypes) {
  if (!condition || typeof condition !== "object") return null;

  if (condition.always === true) {
    return {};
  }

  const { param, eq, neq, in: inValues, nin, exists } = condition;
  if (typeof param !== "string" || !param.trim()) {
    return null;
  }

  const jsonType = paramTypes.get(param) || "string";

  if (eq !== undefined) {
    return {
      required: [param],
      properties: {
        [param]: { const: coerceValueForType(eq, jsonType) },
      },
    };
  }

  if (neq !== undefined) {
    return {
      not: {
        required: [param],
        properties: {
          [param]: { const: coerceValueForType(neq, jsonType) },
        },
      },
    };
  }

  if (Array.isArray(inValues) && inValues.length > 0) {
    return {
      required: [param],
      properties: {
        [param]: {
          enum: inValues.map((v) => coerceValueForType(v, jsonType)),
        },
      },
    };
  }

  if (Array.isArray(nin) && nin.length > 0) {
    return {
      not: {
        required: [param],
        properties: {
          [param]: {
            enum: nin.map((v) => coerceValueForType(v, jsonType)),
          },
        },
      },
    };
  }

  if (exists !== undefined) {
    return exists ? { required: [param] } : { not: { required: [param] } };
  }

  return null;
}

function buildConsequenceClause(consequence) {
  if (!consequence || typeof consequence !== "object") return null;

  const clauses = [];

  if (Array.isArray(consequence.require) && consequence.require.length > 0) {
    const reqFields = consequence.require.filter((p) => typeof p === "string" && p.trim());
    if (reqFields.length > 0) {
      clauses.push({ required: reqFields });
    }
  }

  if (Array.isArray(consequence.anyOf) && consequence.anyOf.length > 0) {
    const anyFields = consequence.anyOf.filter((p) => typeof p === "string" && p.trim());
    if (anyFields.length > 0) {
      clauses.push({
        anyOf: anyFields.map((field) => ({ required: [field] })),
      });
    }
  }

  if (Array.isArray(consequence.forbid) && consequence.forbid.length > 0) {
    const forbidFields = consequence.forbid.filter((p) => typeof p === "string" && p.trim());
    if (forbidFields.length === 1) {
      clauses.push({ not: { required: [forbidFields[0]] } });
    } else if (forbidFields.length > 1) {
      clauses.push({
        not: {
          anyOf: forbidFields.map((field) => ({ required: [field] })),
        },
      });
    }
  }

  if (typeof consequence.reject === "string" && consequence.reject.trim().length > 0) {
    const cleanReason = sanitizeSchemaText(consequence.reject) || "Invalid parameter combination.";
    clauses.push({
      not: {},
      description: cleanReason,
    });
  }

  if (clauses.length === 0) return null;
  if (clauses.length === 1) return clauses[0];
  return { allOf: clauses };
}

/**
 * Converts a model manifest (or canonical schema DTO) into a pure
 * JSON Schema Draft 2020-12 specification without leaking provider internals.
 *
 * @param {object} model
 * @returns {object}
 */
export function buildJsonSchema202012(model = {}) {
  const canonicalInputs = getModelSchema(model || {});
  const rawParams =
    Object.keys(canonicalInputs).length > 0
      ? canonicalInputs
      : model?.parameters && typeof model.parameters === "object"
        ? model.parameters
        : {};

  const properties = {};
  const required = [];
  const paramTypes = new Map();

  for (const [paramName, paramDef] of Object.entries(rawParams)) {
    if (!paramName || paramName.startsWith("_")) continue;
    const mapped = mapParameterToProperty(paramName, paramDef);
    properties[paramName] = mapped;
    paramTypes.set(paramName, mapped.type);
    if (paramDef?.required === true) {
      required.push(paramName);
    }
  }

  const schema = {
    $schema: JSON_SCHEMA_DRAFT_2020_12,
    type: "object",
    additionalProperties: false,
    properties,
    required,
  };

  const rules = Array.isArray(model?.rules) ? model.rules : [];
  const allOf = [];

  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    const ifClause = buildConditionClause(rule.if, paramTypes);
    const thenClause = buildConsequenceClause(rule.then);
    if (ifClause && thenClause) {
      allOf.push({
        if: ifClause,
        then: thenClause,
      });
    }
  }

  if (allOf.length > 0) {
    schema.allOf = allOf;
  }

  return schema;
}

export default buildJsonSchema202012;
