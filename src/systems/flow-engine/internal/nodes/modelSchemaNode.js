/**
 * Built-in Model Schema Inspector Public Base Node (`models.schema@1`, visibility: "public").
 *
 * Pure under Rule R21 (imports ONLY `#shared`, `../errors.js`, and `./modelNodeUtils.js`;
 * zero static `#models/tools` import):
 *   - Inspects any model from the injected `#models/tools` port (`getModelSchema` / `getCatalog`).
 *   - Optional `requireActive` (default `true`) rejects maintenance/deprecated/disabled models.
 *   - Optional `allowedDomains` (e.g. `["video"]`) enforces model domain eligibility fail-closed.
 *   - Returns canonical metadata (`id`, `displayName`, `domain`, `modelStatus`, `tasks`,
 *     `modalities`, `requiredInputs`, `parameterKeys`, `supports`, `parameters`, `status`)
 *     so downstream `core.if` / `core.switch` nodes can branch dynamically on model capabilities
 *     without ever hardcoding model IDs.
 */
import { z } from "#shared";
import { FlowInfrastructureError, FlowValidationError } from "../errors.js";
import { assertModelActive, resolveModelSchema } from "./modelNodeUtils.js";

export const DEFAULT_MODEL_SCHEMA_TIMEOUT_MS = 5_000;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MODEL_SCHEMA_ERROR_OPTS = Object.freeze({ nodeType: "models.schema", label: "Model" });

function setOwnProp(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneSafeParameters(rawParams) {
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    return {};
  }
  const out = {};
  for (const [key, def] of Object.entries(rawParams)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    setOwnProp(out, key, structuredClone(def));
  }
  return out;
}

function deriveRequiredInputs(modelSchema, parameters) {
  if (Array.isArray(modelSchema?.requiredInputs)) {
    return modelSchema.requiredInputs.filter((k) => typeof k === "string");
  }
  return Object.entries(parameters)
    .filter(([, def]) => def && typeof def === "object" && def.required === true)
    .map(([key]) => key);
}

function buildSupportsMap(parameters) {
  const supports = {};
  const hasParam = (key) => Object.prototype.hasOwnProperty.call(parameters, key);

  for (const key of Object.keys(parameters)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    setOwnProp(supports, key, true);
  }

  setOwnProp(supports, "referenceImages", hasParam("images") || hasParam("reference_images"));
  setOwnProp(supports, "referenceVideos", hasParam("reference_videos") || hasParam("reference_video"));
  setOwnProp(
    supports,
    "referenceAudio",
    hasParam("audio_urls") || hasParam("audio_url") || hasParam("input_audio")
  );

  return supports;
}

export const modelSchemaNode = {
  defaultTimeoutMs: DEFAULT_MODEL_SCHEMA_TIMEOUT_MS,

  description: {
    name: "models.schema",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Get Model Schema",
    category: "models",
    summary:
      "Inspects any model in the catalog and returns its canonical domain, status, modalities, requiredInputs, parameterKeys, supports capability flags, and parameter definitions for dynamic schema-driven branching.",
    capabilities: ["models.schema"],
    defaultTimeoutMs: DEFAULT_MODEL_SCHEMA_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Model Schema" }],
    properties: [
      {
        key: "model",
        displayName: "Model",
        type: "model_select",
        supportsExpressions: true,
        required: true,
      },
      {
        key: "requireActive",
        displayName: "Require Active",
        type: "boolean",
        default: true,
        required: false,
      },
      {
        key: "allowedDomains",
        displayName: "Allowed Domains",
        type: "json",
        required: false,
      },
    ],
  },

  paramsSchema: z
    .object({
      model: z
        .string()
        .min(1, "model must be a non-empty string")
        .refine((v) => v.trim().length > 0, "model must not be blank"),
      requireActive: z.boolean().default(true),
      allowedDomains: z
        .array(z.string().trim().min(1, "domain must be a non-empty string"))
        .min(1, "allowedDomains must contain at least one domain when provided")
        .max(20, "allowedDomains must contain at most 20 domains")
        .optional(),
      timeoutMs: z.number().positive().optional(),
    })
    .strict(),

  async execute(ctx) {
    if (
      !ctx.models ||
      (typeof ctx.models.getModelSchema !== "function" &&
        typeof ctx.models.getCatalog !== "function")
    ) {
      throw new FlowInfrastructureError(
        "Flow models port (getModelSchema or getCatalog) is not configured",
        {
          code: "FLOW_MODELS_PORT_UNAVAILABLE",
          kind: "permanent",
          statusCode: 500,
          nodeId: ctx.nodeId,
        }
      );
    }

    const { model: rawModel, requireActive, allowedDomains } = ctx.params;
    const modelId = rawModel.trim();

    const modelSchema = resolveModelSchema(ctx.models, modelId, ctx.nodeId, MODEL_SCHEMA_ERROR_OPTS);
    if (!modelSchema) {
      throw new FlowValidationError(`Model "${modelId}" not found`, {
        code: "FLOW_MODEL_NOT_FOUND",
        statusCode: 404,
        nodeId: ctx.nodeId,
        context: { modelId },
      });
    }

    if (requireActive !== false) {
      assertModelActive(modelSchema, modelId, ctx.nodeId, "Model");
    }

    const domain = typeof modelSchema.domain === "string" && modelSchema.domain ? modelSchema.domain : "unknown";
    if (Array.isArray(allowedDomains) && allowedDomains.length > 0 && !allowedDomains.includes(domain)) {
      throw new FlowValidationError(
        `Model "${modelSchema.id || modelId}" (domain "${domain}") is not eligible (allowed domains: ${allowedDomains.join(", ")})`,
        {
          code: "FLOW_MODEL_DOMAIN_MISMATCH",
          statusCode: 400,
          nodeId: ctx.nodeId,
          context: { modelId: modelSchema.id || modelId, domain, allowedDomains },
        }
      );
    }

    const rawParams = modelSchema.parameters ?? modelSchema.canonicalInputs ?? {};
    const parameters = cloneSafeParameters(rawParams);
    const parameterKeys = Object.keys(parameters);
    const supports = buildSupportsMap(parameters);
    const id = modelSchema.id || modelSchema.modelId || modelId;

    return {
      kind: "output",
      outputs: [
        [
          {
            json: {
              id,
              displayName: modelSchema.displayName || id,
              domain,
              modelStatus: modelSchema.status || "active",
              tasks: Array.isArray(modelSchema.tasks) ? [...modelSchema.tasks] : [],
              modalities:
                modelSchema.modalities && typeof modelSchema.modalities === "object"
                  ? structuredClone(modelSchema.modalities)
                  : { input: [], output: [] },
              requiredInputs: deriveRequiredInputs(modelSchema, parameters),
              parameterKeys,
              supports,
              parameters,
              status: "completed",
            },
          },
        ],
      ],
    };
  },
};

export default modelSchemaNode;
