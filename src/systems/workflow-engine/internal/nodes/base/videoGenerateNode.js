import { calculateCost, getModelSchema } from "#models/tools";
import {
  WorkflowValidationError,
  WorkflowCompilationError,
} from "../../errors.js";
import {
  extractNodeCostAmount,
  normalizeImages,
  normalizeParameters,
  invokeModelGeneration,
  extractVideoOutput,
} from "./mediaNodeHelpers.js";

function getOptionalModelSchema(model) {
  if (!model || typeof model !== "string" || !model.trim()) return null;
  try {
    return getModelSchema(model.trim());
  } catch {
    // Unknown/test model not registered in catalog
    return null;
  }
}

function normalizeOptionalUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  return trimmed || null;
}

function hasNonEmptyParam(params, key) {
  const value = params[key];
  return typeof value === "string" ? value.trim().length > 0 : Boolean(value);
}

function hasNonEmptyArrayParam(params, key) {
  return Array.isArray(params[key]) && params[key].length > 0;
}

function capArrayForParam(items, paramDef) {
  const maxVal = Number(paramDef?.max);
  if (Number.isInteger(maxVal) && maxVal >= 1 && items.length > maxVal) {
    return items.slice(0, maxVal);
  }
  return items;
}

function attachOptionalMediaParams(target, inputs = {}, schema = null) {
  const startImageUrl = normalizeOptionalUrl(inputs.start_image_url);
  if (startImageUrl && !hasNonEmptyParam(target, "input_image")) {
    target.input_image = startImageUrl;
  }

  const endImageUrl = normalizeOptionalUrl(inputs.end_image_url);
  if (endImageUrl && !hasNonEmptyParam(target, "last_frame")) {
    target.last_frame = endImageUrl;
  }

  const inputVideoUrl = normalizeOptionalUrl(inputs.input_video_url);
  if (inputVideoUrl && !hasNonEmptyParam(target, "input_video")) {
    target.input_video = inputVideoUrl;
  }

  const references = normalizeImages(inputs.references);
  if (references.length > 0) {
    const schemaParams = schema?.parameters || null;
    if (schemaParams) {
      if (schemaParams.reference_images) {
        if (!hasNonEmptyArrayParam(target, "reference_images")) {
          target.reference_images = capArrayForParam(references, schemaParams.reference_images);
        }
      } else if (schemaParams.images) {
        if (!hasNonEmptyArrayParam(target, "images")) {
          target.images = capArrayForParam(references, schemaParams.images);
        }
      } else if (schemaParams.input_image) {
        if (!hasNonEmptyParam(target, "input_image")) {
          target.input_image = references[0];
        }
      }
    } else if (
      !hasNonEmptyArrayParam(target, "reference_images") &&
      !hasNonEmptyArrayParam(target, "images") &&
      !hasNonEmptyParam(target, "input_image")
    ) {
      target.images = references;
    }
  }

  return target;
}

export const VideoGenerateNode = {
  type: "base.video_generate",
  category: "video",
  OUTPUT_NODE: false,
  CACHEABLE: false,

  INPUT_TYPES: {
    required: {
      model: { type: "STRING" },
      prompt: { type: "STRING" },
    },
    optional: {
      start_image_url: { type: "IMAGE_URL" },
      end_image_url: { type: "IMAGE_URL" },
      input_video_url: { type: "VIDEO_URL" },
      references: { type: "ARRAY", default: [] },
      parameters: { type: "JSON", default: {} },
    },
  },

  RETURN_TYPES: {
    status: "STRING",
    video_url: "VIDEO_URL",
    assets: "ARRAY",
    metadata: "JSON",
  },

  estimateCost(plannedInputs = {}) {
    if (!plannedInputs.model || (typeof plannedInputs.model === "string" && !plannedInputs.model.trim())) {
      throw new WorkflowCompilationError("Missing required model for base.video_generate cost estimation");
    }
    const schema = getOptionalModelSchema(plannedInputs.model);
    const hasPromptParam = !schema || Boolean(schema.parameters?.prompt);
    const baseParams = normalizeParameters(plannedInputs.parameters);
    const costParams = attachOptionalMediaParams(
      {
        ...(hasPromptParam ? { prompt: plannedInputs.prompt || "<planned>" } : {}),
        ...baseParams,
      },
      plannedInputs,
      schema
    );
    const res = calculateCost(plannedInputs.model, costParams);
    return extractNodeCostAmount(res, plannedInputs.model, "base.video_generate");
  },

  async execute(inputs = {}, ctx = {}) {
    if (!inputs.model || (typeof inputs.model === "string" && !inputs.model.trim())) {
      throw new WorkflowValidationError("model is required for base.video_generate", { field: "model" });
    }

    const schema = getOptionalModelSchema(inputs.model);
    const hasPromptParam = !schema || Boolean(schema.parameters?.prompt);
    const isPromptRequired = !schema ? true : schema.parameters?.prompt?.required === true;
    const rawPrompt = typeof inputs.prompt === "string" ? inputs.prompt : "";
    const trimmedPrompt = rawPrompt.trim();

    if (isPromptRequired && !trimmedPrompt) {
      throw new WorkflowValidationError("prompt is required for base.video_generate", { field: "prompt" });
    }

    const includePrompt = hasPromptParam && trimmedPrompt.length > 0;
    const baseParams = { ...normalizeParameters(inputs.parameters) };
    if (includePrompt) {
      baseParams.prompt = rawPrompt;
    } else {
      delete baseParams.prompt;
    }

    const params = attachOptionalMediaParams(baseParams, inputs, schema);

    const res = await invokeModelGeneration({
      model: inputs.model,
      ...(includePrompt ? { prompt: rawPrompt } : {}),
      params,
      ctx,
    });

    const { url, assets } = extractVideoOutput(res, inputs.model, "Provider returned no video URL");

    return {
      status: "success",
      video_url: url,
      assets,
      metadata: {
        model: inputs.model,
        ...(res?.metadata || {}),
      },
    };
  },
};

export default VideoGenerateNode;
