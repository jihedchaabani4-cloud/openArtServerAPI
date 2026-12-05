import {
  UnknownParameterError,
  InvalidEnumValueError,
  ValidationError,
  UnsupportedCapabilityError,
} from "../errors.js";
import { evaluateRules } from "./conditionalRules.js";

// Framework-level properties exempt from canonical unknown/binding parameter checks
const FRAMEWORK_EXEMPT = new Set([
  "operation",
  "userId",
  "idempotencyKey",
  "domain",
  "model",
  "modelKey",
  "modelFamily",
  "asset_id",
  "assetId",
  "workflow_id",
  "workflowId",
  "project_id",
  "projectId",
  "media_id",
  "mediaId",
  "parameters",
  "references",
  "skill",
  "skills",
  "jsonMode",
  "userPrompt",
  "systemPromptOverride",
]);

/**
 * Canonical Input Validator
 *
 * Validates raw caller input against the canonical schema defined in model.json.
 *
 * ── Behavior ─────────────────────────────────────────────────────────────────
 * By default (allowUnknown: false):
 *   - Unknown parameters → throws UnknownParameterError
 *   - Invalid enum values → throws InvalidEnumValueError
 *   - Missing required fields → throws ValidationError
 *
 * With allowUnknown: true:
 *   - Unknown parameters are passed through as-is (useful for custom adapters)
 *
 * Framework-injected parameters always exempt from unknown check:
 *   operation, userId, idempotencyKey, domain
 *
 * After field validation, conditional rules are evaluated:
 *   model.json → operations.<op>.rules[] → see conditionalRules.js
 * ────────────────────────────────────────────────────────────────────────────
 *
 * @param {object} operationDefOrSchema - model.json operation object OR canonicalInputs map directly
 * @param {object} rawInput             - Caller-supplied input
 * @param {object} [opts]
 * @param {boolean} [opts.allowUnknown=false] - Pass unknown params through
 * @returns {object} cleanInput         - Validated, clean input (unknowns stripped unless allowUnknown)
 */
/**
 * Resolves the unified canonical input schema for a model.
 * If model declares model.canonicalInputs, it is the authoritative source of truth.
 * Otherwise, merges canonicalInputs across all operations defined on the model,
 * ensuring no valid semantic parameter is ever dropped or falsely rejected.
 *
 * @param {object} model
 * @returns {object} unified parameter schema map
 */
export function getModelSchema(model = {}) {
  if (model.canonicalInputs && Object.keys(model.canonicalInputs).length > 0) {
    return model.canonicalInputs;
  }
  const merged = {};
  if (model.operations && typeof model.operations === "object") {
    const opEntries = Object.values(model.operations);
    const opCount = opEntries.length;
    const requiredCounts = {};

    for (const opDef of opEntries) {
      if (opDef?.canonicalInputs) {
        for (const [k, v] of Object.entries(opDef.canonicalInputs)) {
          if (!merged[k]) {
            merged[k] = { ...v };
          }
          if (v.required) {
            requiredCounts[k] = (requiredCounts[k] || 0) + 1;
          }
        }
      }
    }

    // Only mark required if required across all declared operations
    for (const [k, v] of Object.entries(merged)) {
      if (v.required && (requiredCounts[k] || 0) < opCount) {
        merged[k] = { ...v, required: false };
      }
    }
  }
  return merged;
}

export function validateCanonicalInput(operationDefOrSchema = {}, rawInput = {}, opts = {}) {
  const schema = operationDefOrSchema.parameters || operationDefOrSchema.canonicalInputs || operationDefOrSchema;
  const rules = operationDefOrSchema.rules || [];
  const allowUnknown = opts.allowUnknown === true;

  const cleanInput = {};

  // Validate all schema-defined parameters
  for (const [paramName, paramDef] of Object.entries(schema)) {
    const value = rawInput[paramName];
    const isMissing = value === undefined || value === null || value === "";

    if (isMissing) {
      if (paramDef.required === true) {
        throw new ValidationError(`Required parameter "${paramName}" is missing`, {
          field: paramName,
        });
      }
      // Apply default if defined
      if (paramDef.default !== undefined) {
        cleanInput[paramName] = paramDef.default;
      }
      continue;
    }

    // Type coercion and checking
    let coerced = value;

    if (paramDef.type === "number") {
      if (typeof value === "string") {
        const trimmed = value.trim();
        const n = trimmed === "" ? NaN : Number(trimmed);
        if (!Number.isFinite(n)) {
          throw new ValidationError(`Parameter "${paramName}" must be a finite number`, {
            field: paramName,
          });
        }
        coerced = n;
      } else if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new ValidationError(`Parameter "${paramName}" must be a finite number`, {
          field: paramName,
        });
      }
    }

    if (paramDef.type === "boolean" && typeof value === "string") {
      coerced = value === "true" || value === "1";
    }

    // Enum validation (values array)
    if (Array.isArray(paramDef.values) && paramDef.values.length > 0) {
      const strValue = String(coerced);
      const strValues = paramDef.values.map(String);
      if (!strValues.includes(strValue)) {
        throw new InvalidEnumValueError(paramName, coerced, paramDef.values);
      }
    }

    // Numeric min/max bounds validation
    if (paramDef.type === "number") {
      if (typeof paramDef.min === "number" && coerced < paramDef.min) {
        throw new ValidationError(
          `Parameter "${paramName}" must be at least ${paramDef.min} (received ${coerced}).`,
          { field: paramName }
        );
      }
      if (typeof paramDef.max === "number" && coerced > paramDef.max) {
        throw new ValidationError(
          `Parameter "${paramName}" must be at most ${paramDef.max} (received ${coerced}).`,
          { field: paramName }
        );
      }
    }

    // Array type and min/max length validation (e.g., images.max)
    if (paramDef.type === "array") {
      if (!Array.isArray(coerced)) {
        throw new ValidationError(`Parameter "${paramName}" must be an array`, {
          field: paramName,
        });
      }
      if (typeof paramDef.min === "number" && coerced.length < paramDef.min) {
        throw new ValidationError(
          `Parameter "${paramName}" requires at least ${paramDef.min} item${paramDef.min === 1 ? "" : "s"} (received ${coerced.length}).`,
          { field: paramName }
        );
      }
      if (typeof paramDef.max === "number" && coerced.length > paramDef.max) {
        throw new ValidationError(
          `Parameter "${paramName}" supports at most ${paramDef.max} item${paramDef.max === 1 ? "" : "s"} (received ${coerced.length}).`,
          { field: paramName }
        );
      }
    }

    cleanInput[paramName] = coerced;
  }

  // Handle unknown parameters from rawInput
  for (const key of Object.keys(rawInput)) {
    if (key in schema || FRAMEWORK_EXEMPT.has(key)) {
      continue;
    }
    if (allowUnknown) {
      cleanInput[key] = rawInput[key];
    } else {
      throw new UnknownParameterError(key);
    }
  }

  // Evaluate conditional rules after all fields are validated
  if (rules.length > 0) {
    evaluateRules(rules, cleanInput, schema);
  }

  return cleanInput;
}

/**
 * Validates that cleanInput satisfies the specific binding's implementation constraints.
 * A binding can only NARROW the model universe (via valueMap or constraints), never widen it.
 *
 * Additionally verifies that any canonical parameter explicitly supplied by the caller (in rawInput)
 * is supported and mapped by this binding, preventing silent parameter dropping.
 *
 * @param {object} binding     - Resolved execution binding
 * @param {object} cleanInput  - Validated canonical input
 * @param {object} [rawInput]  - Raw caller input (used to determine explicitly supplied parameters)
 * @throws {UnsupportedCapabilityError} If an input value or parameter is not supported by this binding
 */
export function validateBindingConstraints(binding, cleanInput = {}, rawInput = null) {
  if (!binding) return;

  // 1. Prevent silent parameter dropping: reject canonical parameters supplied by caller that are not supported/mapped
  if (!binding.customAdapter) {
    const parameterMap = binding.parameterMap || {};
    const passthrough = new Set(binding.passthroughParameters || []);
    const suppliedSource = rawInput !== null && rawInput !== undefined ? rawInput : cleanInput;

    for (const [key, val] of Object.entries(suppliedSource)) {
      if (val === undefined || val === null || FRAMEWORK_EXEMPT.has(key)) continue;
      // If the parameter is recognized in cleanInput (canonical schema parameter), it must be mapped
      if (Object.prototype.hasOwnProperty.call(cleanInput, key)) {
        if (!Object.prototype.hasOwnProperty.call(parameterMap, key) && !passthrough.has(key)) {
          throw new UnsupportedCapabilityError(
            `Binding "${binding.providerId}" for model "${binding.modelId}" does not support parameter "${key}".`
          );
        }
      }
    }
  }

  // 2. Check parameterMap.valueMap narrowing
  if (binding.parameterMap) {
    for (const [canonicalParam, mappingDef] of Object.entries(binding.parameterMap)) {
      if (mappingDef && mappingDef.valueMap && typeof mappingDef.valueMap === "object") {
        const callerVal = cleanInput[canonicalParam];
        if (callerVal !== undefined && callerVal !== null) {
          const stringVal = String(callerVal);
          const supportedValues = Object.keys(mappingDef.valueMap);
          if (supportedValues.length > 0 && !supportedValues.includes(stringVal)) {
            throw new UnsupportedCapabilityError(
              `Binding "${binding.providerId}" for model "${binding.modelId}" does not support value "${callerVal}" for parameter "${canonicalParam}". Supported: ${supportedValues.join(", ")}`
            );
          }
        }
      }
    }
  }

  // 3. Check explicit binding.constraints narrowing if declared
  if (binding.constraints && typeof binding.constraints === "object") {
    for (const [param, allowedValues] of Object.entries(binding.constraints)) {
      const callerVal = cleanInput[param];
      if (callerVal !== undefined && callerVal !== null && Array.isArray(allowedValues)) {
        if (!allowedValues.includes(callerVal) && !allowedValues.includes(String(callerVal))) {
          throw new UnsupportedCapabilityError(
            `Binding "${binding.providerId}" constraint violation: parameter "${param}" value "${callerVal}" is not supported. Supported: ${allowedValues.join(", ")}`
          );
        }
      }
    }
  }
}

