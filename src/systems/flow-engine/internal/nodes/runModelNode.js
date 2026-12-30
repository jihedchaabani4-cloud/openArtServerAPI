/**
 * Built-in Universal Schema-Driven Model Runner Public Base Node (`models.run@1`, visibility: "public").
 *
 * Pure under Rule R21 (imports ONLY `#shared`, `../errors.js`, `./urlUtils.js`, and `./modelNodeUtils.js`;
 * zero static `#models/tools` import):
 *   - Runs ANY active model in the `#models/tools` catalog (video, image, upscale, remove_background,
 *     llm, etc.) using just two parameters: `model` and a schema-driven `config` object.
 *   - Security & schema-driven execution:
 *       1. Preserves raw plain `config` via `PlainObjectSchema` (never silently stripped by `z.record`),
 *          deeply checks `Object.getOwnPropertyNames` at every nesting level (max depth 20), and blocks
 *          `__proto__`, `constructor`, and `prototype` fail-closed.
 *       2. Resolves `modelSchema`, enforces active status, and filters `config` strictly to keys
 *          declared in `modelSchema.parameters` (dropping foreign keys plus reserved keys such as
 *          `batch_size` and `output_count`, which are intentionally dropped because `models.run@1`
 *          normalizes and returns a single primary `result`).
 *       3. Strictly requires exempt prose fields (`prompt`, `negative_prompt`, `system_prompt`) to
 *          be strings (or `null`), automatically SSRF-checks and trims every schema-declared URL
 *          parameter (single string or array), and recursively checks nested structured objects/arrays
 *          (e.g. `elements` on `kling_omni`, `messages` on LLMs) using `isSafePublicHttpUrl` without
 *          falsely rejecting normal prose containing colons (e.g. `"Summary: hi"`).
 *       4. Validates filtered inputs via `ctx.models.validateModelInputs` and executes via unified
 *          `ctx.models.runModel`.
 *   - Returns standardized minimal DTO `{ result, status: "completed" }` across every domain
 *     (where `result` is the text response for LLM models or the generated media URL for media models).
 */
import { z } from "#shared";
import { FlowExecutionError, FlowInfrastructureError, FlowValidationError } from "../errors.js";
import { isSafePublicHttpUrl } from "./urlUtils.js";
import {
  BASE_RESERVED_CONFIG_KEYS,
  assertModelActive,
  extractFirstMediaUrl,
  filterConfigForModel,
  maybeMapModelValidationError,
  resolveModelSchema,
} from "./modelNodeUtils.js";

export const DEFAULT_RUN_MODEL_TIMEOUT_MS = 600_000;
export const MAX_RUN_MODEL_PROMPT_BYTES = 16_384;
export const MAX_RUN_MODEL_CONFIG_DEPTH = 20;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_CONFIG_KEYS = new Set(BASE_RESERVED_CONFIG_KEYS);
const EXEMPT_TEXT_KEYS = new Set(["prompt", "negative_prompt", "system_prompt"]);
const URL_DESC_RE = /\burls?\b/i;
const URL_KEY_RE = /(?:^|_)(?:url|urls|image|images|video|videos|frame|audio)$/i;
const NESTED_URL_KEY_RE =
  /(?:^|_)(?:url|urls|uri|uris|image|images|video|videos|audio|frame|frames|src|href)$/i;
const AUTHORITY_URI_RE = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i;
const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|data|file|blob):(?!\s)/i;
const RUN_MODEL_ERROR_OPTS = Object.freeze({ nodeType: "models.run", label: "Model" });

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

function assertSafeKey(key, nodeId) {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new FlowValidationError(`Forbidden key "${key}" in models.run config`, {
      code: "FLOW_NODE_PARAMS_INVALID",
      nodeId,
    });
  }
}

function sanitizeConfigRecursive(value, nodeId, depth = 0) {
  if (depth > MAX_RUN_MODEL_CONFIG_DEPTH) {
    throw new FlowValidationError(
      `models.run config exceeds maximum nesting depth (${MAX_RUN_MODEL_CONFIG_DEPTH})`,
      { code: "FLOW_NODE_PARAMS_INVALID", nodeId }
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeConfigRecursive(item, nodeId, depth + 1));
  }
  if (isPlainObject(value)) {
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      assertSafeKey(ownKey, nodeId);
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      assertSafeKey(k, nodeId);
      setOwnProp(out, k, sanitizeConfigRecursive(v, nodeId, depth + 1));
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      assertSafeKey(ownKey, nodeId);
    }
    try {
      return structuredClone(value);
    } catch {
      throw new FlowValidationError("models.run config value is not cloneable", {
        code: "FLOW_NODE_PARAMS_INVALID",
        nodeId,
      });
    }
  }
  return value;
}

function isUrlSchemaParam(key, def) {
  if (EXEMPT_TEXT_KEYS.has(key)) {
    return false;
  }
  if (def) {
    if (Array.isArray(def.values)) {
      return false;
    }
    if (def.type !== "string" && def.type !== "array") {
      return false;
    }
    return URL_DESC_RE.test(def.description || "") || URL_KEY_RE.test(key);
  }
  return URL_KEY_RE.test(key);
}

function assertPublicUrlValue(raw, pathLabel, modelId, nodeId) {
  const trimmed = typeof raw === "string" ? raw.trim() : null;
  if (trimmed === null || !isSafePublicHttpUrl(trimmed)) {
    throw new FlowValidationError(
      `Invalid or unsafe URL in models.run config.${pathLabel} for model "${modelId}": must be a public http(s) URL`,
      {
        code: "FLOW_MODEL_PARAMS_INVALID",
        statusCode: 400,
        nodeId,
        context: { modelId, param: pathLabel },
      }
    );
  }
  return trimmed;
}

function inspectAndNormalizeNestedUrls(value, { pathLabel, keyImpliesUrl, modelId, nodeId }) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (keyImpliesUrl || AUTHORITY_URI_RE.test(trimmed) || DANGEROUS_SCHEME_RE.test(trimmed)) {
      return assertPublicUrlValue(trimmed, pathLabel, modelId, nodeId);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, i) =>
      inspectAndNormalizeNestedUrls(item, {
        pathLabel: `${pathLabel}[${i}]`,
        keyImpliesUrl,
        modelId,
        nodeId,
      })
    );
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      setOwnProp(
        out,
        k,
        inspectAndNormalizeNestedUrls(v, {
          pathLabel: `${pathLabel}.${k}`,
          keyImpliesUrl: NESTED_URL_KEY_RE.test(k),
          modelId,
          nodeId,
        })
      );
    }
    return out;
  }
  return value;
}

function extractTextOutput(res) {
  if (typeof res === "string") return res;
  if (res && typeof res === "object") {
    if (typeof res.content === "string") return res.content;
    if (typeof res.text === "string") return res.text;
    if (typeof res.raw === "string") return res.raw;
  }
  return "";
}

// Preserve raw plain objects (including own `__proto__` keys) rather than letting `z.record` strip them silently
const PlainObjectSchema = z.custom((value) => isPlainObject(value), {
  message: "config must be a plain JSON object",
});

export const runModelNode = {
  defaultTimeoutMs: DEFAULT_RUN_MODEL_TIMEOUT_MS,

  description: {
    name: "models.run",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Run Model",
    category: "models",
    summary:
      "Runs any active model from the models catalog via unified runModel using only model and a schema-driven config object. Returns { result, status } where result is the generated media URL or LLM text.",
    capabilities: ["models.run"],
    defaultTimeoutMs: DEFAULT_RUN_MODEL_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Model Output" }],
    properties: [
      {
        key: "model",
        displayName: "Model",
        type: "model_select",
        supportsExpressions: true,
        required: true,
      },
      {
        key: "config",
        displayName: "Model Config",
        type: "json",
        supportsExpressions: true,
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
      config: PlainObjectSchema.default({}),
      timeoutMs: z.number().positive().optional(),
    })
    .strict(),

  async execute(ctx) {
    if (!ctx.models || typeof ctx.models.runModel !== "function") {
      throw new FlowInfrastructureError("Flow models port (runModel) is not configured", {
        code: "FLOW_MODELS_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
        nodeId: ctx.nodeId,
      });
    }

    const { model: rawModel, config } = ctx.params;
    const modelId = rawModel.trim();

    // 1. Resolve model schema & enforce active status
    const modelSchema = resolveModelSchema(ctx.models, modelId, ctx.nodeId, RUN_MODEL_ERROR_OPTS);
    assertModelActive(modelSchema, modelId, ctx.nodeId, "Model");

    // 2. Deep-sanitize config (prototype-key blocking & nesting depth cap)
    const sanitizedConfig = sanitizeConfigRecursive(config, ctx.nodeId, 0);

    // 3. Filter config strictly against model schema parameters (drop foreign/reserved keys)
    const modelParameters = modelSchema?.parameters || null;
    const { filtered: filteredConfig, droppedKeys } = filterConfigForModel(
      sanitizedConfig,
      modelParameters,
      RESERVED_CONFIG_KEYS
    );
    if (droppedKeys.length > 0) {
      ctx.logger.debug({ modelId, droppedKeys }, "FLOW_RUN_MODEL_CONFIG_KEYS_FILTERED");
    }

    // 4. Validate exempt prose fields & apply schema-driven SSRF URL protection (forwarding trimmed URLs)
    for (const [key, val] of Object.entries(filteredConfig)) {
      if (EXEMPT_TEXT_KEYS.has(key)) {
        if (val !== null && typeof val !== "string") {
          throw new FlowValidationError(
            `Invalid models.run config.${key} for model "${modelId}": must be a string`,
            {
              code: "FLOW_MODEL_PARAMS_INVALID",
              statusCode: 400,
              nodeId: ctx.nodeId,
              context: { modelId, param: key },
            }
          );
        }
        continue;
      }

      if (isUrlSchemaParam(key, modelParameters?.[key])) {
        if (typeof val === "string") {
          filteredConfig[key] = assertPublicUrlValue(val, key, modelId, ctx.nodeId);
        } else if (Array.isArray(val)) {
          filteredConfig[key] = val.map((item, i) =>
            assertPublicUrlValue(item, `${key}[${i}]`, modelId, ctx.nodeId)
          );
        } else {
          throw new FlowValidationError(
            `Invalid URL parameter models.run config.${key} for model "${modelId}": expected public http(s) URL string or array`,
            {
              code: "FLOW_MODEL_PARAMS_INVALID",
              statusCode: 400,
              nodeId: ctx.nodeId,
              context: { modelId, param: key },
            }
          );
        }
      } else if (val !== null && typeof val === "object") {
        filteredConfig[key] = inspectAndNormalizeNestedUrls(val, {
          pathLabel: key,
          keyImpliesUrl: false,
          modelId,
          nodeId: ctx.nodeId,
        });
      }
    }

    // 5. Enforce prompt byte cap for non-LLM models
    const domain = modelSchema?.domain || "unknown";
    if (
      domain !== "llm" &&
      typeof filteredConfig.prompt === "string" &&
      Buffer.byteLength(filteredConfig.prompt, "utf8") > MAX_RUN_MODEL_PROMPT_BYTES
    ) {
      throw new FlowValidationError(
        `config.prompt must not exceed ${MAX_RUN_MODEL_PROMPT_BYTES} UTF-8 bytes`,
        {
          code: "FLOW_MODEL_PARAMS_INVALID",
          statusCode: 400,
          nodeId: ctx.nodeId,
          context: { modelId },
        }
      );
    }

    // 6. Validate filtered inputs via `#models/tools` validateModelInputs before provider execution
    if (typeof ctx.models.validateModelInputs === "function") {
      try {
        ctx.models.validateModelInputs(modelId, filteredConfig, {
          allowSystemOnly: true,
          allowInactive: false,
        });
      } catch (err) {
        const mapped = maybeMapModelValidationError(err, modelId, ctx.nodeId, RUN_MODEL_ERROR_OPTS);
        if (mapped) throw mapped;
        throw err;
      }
    }

    // 7. Extract top-level runModel fields and forward remaining params cleanly
    const prompt = typeof filteredConfig.prompt === "string" ? filteredConfig.prompt : undefined;
    const systemPrompt =
      domain === "llm" && typeof filteredConfig.system_prompt === "string"
        ? filteredConfig.system_prompt
        : undefined;
    const images = Array.isArray(filteredConfig.images) ? filteredConfig.images : undefined;

    const forwardParams = {};
    for (const [k, v] of Object.entries(filteredConfig)) {
      if (k === "prompt" && prompt !== undefined) continue;
      if (k === "system_prompt" && systemPrompt !== undefined) continue;
      if (k === "images" && images !== undefined) continue;
      setOwnProp(forwardParams, k, v);
    }

    let res;
    try {
      res = await ctx.models.runModel({
        modelId,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        ...(images !== undefined ? { images } : {}),
        params: forwardParams,
        userId: ctx.userId,
        timeoutMs: ctx.timeoutMs,
        abortSignal: ctx.signal,
      });
    } catch (err) {
      const mapped = maybeMapModelValidationError(err, modelId, ctx.nodeId, RUN_MODEL_ERROR_OPTS);
      if (mapped) throw mapped;
      throw err;
    }

    const providerDurationMs =
      typeof res?.durationMs === "number" && Number.isFinite(res.durationMs)
        ? res.durationMs
        : undefined;

    // 8. Normalize output DTO to `{ result, status: "completed" }` across all domains
    if (domain === "llm") {
      const text = extractTextOutput(res);
      return {
        kind: "output",
        outputs: [[{ json: { result: text, status: "completed" } }]],
        ...(providerDurationMs !== undefined ? { providerDurationMs } : {}),
      };
    }

    const url = extractFirstMediaUrl(
      res,
      domain === "video" ? ["videos", "images", "audio"] : ["images", "videos", "audio"]
    );
    if (!url) {
      throw new FlowExecutionError(`Model "${modelId}" did not return a valid media URL`, {
        code: "FLOW_MODEL_OUTPUT_MISSING",
        kind: "permanent",
        statusCode: 502,
        nodeId: ctx.nodeId,
        context: { modelId, domain },
      });
    }

    return {
      kind: "output",
      outputs: [[{ json: { result: url, status: "completed" } }]],
      ...(providerDurationMs !== undefined ? { providerDurationMs } : {}),
    };
  },
};

export default runModelNode;
