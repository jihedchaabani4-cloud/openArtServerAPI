import { calculateCost, getModelSchema, getCatalog } from "#models/tools";
import { createLogger } from "#shared";
import {
  WorkflowValidationError,
  WorkflowCompilationError,
} from "../../errors.js";
import {
  extractNodeCostAmount,
  normalizeImages,
  normalizeParameters,
  invokeModelGeneration,
  extractImageOutput,
} from "./mediaNodeHelpers.js";

const logger = createLogger("workflow.image_generate");

function getOptionalModelSchema(model) {
  if (!model || typeof model !== "string" || !model.trim()) return null;
  try {
    return getModelSchema(model.trim());
  } catch {
    // Unknown/test model not registered in catalog
    return null;
  }
}

export function inspectModelMetadata(modelId) {
  const schema = getOptionalModelSchema(modelId);
  if (!schema) return null;
  let isSystemOnly = false;
  try {
    const systemModels = getCatalog({ systemOnly: true });
    isSystemOnly = Array.isArray(systemModels) && systemModels.some((m) => m.id === schema.id);
  } catch {
    isSystemOnly = false;
  }
  return {
    schema,
    isSystemOnly,
  };
}

function getModelMaxImages(model, schema = null) {
  const resolvedSchema = schema || getOptionalModelSchema(model);
  const maxVal = Number(resolvedSchema?.parameters?.images?.max);
  if (Number.isInteger(maxVal) && maxVal >= 1) return maxVal;
  if (resolvedSchema?.parameters?.input_image && !resolvedSchema?.parameters?.images) return 1;
  return null;
}

function capImagesForModel(images, model, schema = null) {
  const maxImages = getModelMaxImages(model, schema);
  if (maxImages !== null && images.length > maxImages) {
    logger.warn(
      { model, receivedCount: images.length, maxImages },
      "Capping resolved reference images to model images.max limit"
    );
    return images.slice(0, maxImages);
  }
  return images;
}

function isValidImageUrl(url) {
  return typeof url === "string" && /^https?:\/\/\S+$/i.test(url.trim());
}

function hasImagesParam(params) {
  return normalizeImages(params.images).length > 0;
}

function hasValidImagesParam(params) {
  return normalizeImages(params.images).some(isValidImageUrl);
}

function hasValidInputImageParam(params) {
  return isValidImageUrl(params.input_image);
}

function hasNonEmptyInputImageParam(params) {
  return typeof params.input_image === "string" && params.input_image.trim().length > 0;
}

function attachSchemaAwareImages(params, images, model, schema) {
  const schemaParams = schema?.parameters || null;
  const cappedImages = capImagesForModel(images, model, schema);

  if (!schemaParams) {
    // Unknown/test model not in catalog: preserve legacy images behavior
    if (cappedImages.length > 0 && !hasImagesParam(params)) {
      params.images = cappedImages;
    } else if (hasImagesParam(params)) {
      params.images = capImagesForModel(normalizeImages(params.images), model, schema);
    }
    return cappedImages;
  }

  const supportsImages = Boolean(schemaParams.images);
  const supportsInputImage = Boolean(schemaParams.input_image);

  if (supportsImages) {
    if (cappedImages.length > 0 && !hasImagesParam(params)) {
      params.images = cappedImages;
    } else if (hasImagesParam(params)) {
      params.images = capImagesForModel(normalizeImages(params.images), model, schema);
    }
  } else if (supportsInputImage) {
    const paramImages = normalizeImages(params.images);
    delete params.images;
    const candidate = cappedImages[0] || paramImages[0] || null;
    if (candidate && !hasNonEmptyInputImageParam(params)) {
      params.input_image = candidate;
    }
  } else {
    // Model declares neither images nor input_image: never inject unknown images param
    delete params.images;
  }

  return cappedImages;
}

function normalizeOperation(rawOperation) {
  return typeof rawOperation === "string" ? rawOperation.trim().toLowerCase() : "";
}

export const ImageGenerateNode = {
  type: "base.image_generate",
  category: "image",
  OUTPUT_NODE: false,
  CACHEABLE: false,

  INPUT_TYPES: {
    required: {
      model: { type: "STRING" },
      prompt: { type: "STRING" },
    },
    optional: {
      images: { type: "ARRAY", default: [] },
      operation: { type: "STRING" },
      parameters: { type: "JSON", default: {} },
    },
  },

  RETURN_TYPES: {
    status: "STRING",
    image_url: "IMAGE_URL",
    assets: "ARRAY",
    metadata: "JSON",
  },

  estimateCost(plannedInputs = {}) {
    if (!plannedInputs.model) {
      throw new WorkflowCompilationError("Missing required model for base.image_generate cost estimation");
    }
    const schema = getOptionalModelSchema(plannedInputs.model);
    const hasPromptParam = !schema || Boolean(schema.parameters?.prompt);
    const baseParams = normalizeParameters(plannedInputs.parameters);
    const images = normalizeImages(plannedInputs.images);
    const operation = normalizeOperation(plannedInputs.operation);

    if (operation === "remove_background") {
      const trimmedPrompt = typeof plannedInputs.prompt === "string" ? plannedInputs.prompt.trim() : "";
      const sourceUrl =
        images[0] ||
        (typeof baseParams.input_image === "string" && baseParams.input_image.trim()) ||
        "https://planned.edit/source.png";
      const costInput = {
        ...baseParams,
        input_image: sourceUrl,
        ...(hasPromptParam && trimmedPrompt ? { prompt: trimmedPrompt } : {}),
      };
      delete costInput.images;
      const res = calculateCost(plannedInputs.model, costInput);
      return extractNodeCostAmount(res, plannedInputs.model, "base.image_generate");
    }

    const costInput = {
      ...(hasPromptParam ? { prompt: plannedInputs.prompt || "<planned>" } : {}),
      ...baseParams,
    };
    attachSchemaAwareImages(costInput, images, plannedInputs.model, schema);

    if (operation === "edit") {
      costInput.operation = "edit";
      const hasPlannedSource =
        images.length > 0 ||
        hasImagesParam(costInput) ||
        hasNonEmptyInputImageParam(costInput);
      if (!hasPlannedSource) {
        if (!schema || schema.parameters?.images) {
          costInput.images = ["https://planned.edit/source.png"];
        } else if (schema.parameters?.input_image) {
          costInput.input_image = "https://planned.edit/source.png";
        }
      }
    }
    const res = calculateCost(plannedInputs.model, costInput);
    return extractNodeCostAmount(res, plannedInputs.model, "base.image_generate");
  },

  async execute(inputs = {}, ctx = {}) {
    if (!inputs.model || (typeof inputs.model === "string" && !inputs.model.trim())) {
      throw new WorkflowValidationError("model is required for base.image_generate", { field: "model" });
    }

    const schema = getOptionalModelSchema(inputs.model);
    const hasPromptParam = !schema || Boolean(schema.parameters?.prompt);
    const isPromptRequired = !schema ? true : schema.parameters?.prompt?.required === true;
    const operation = normalizeOperation(inputs.operation);
    const images = normalizeImages(inputs.images);

    if (operation === "remove_background") {
      const baseParams = normalizeParameters(inputs.parameters);
      const sourceUrl =
        images.find(isValidImageUrl) ||
        (isValidImageUrl(baseParams.input_image) ? baseParams.input_image.trim() : null);
      if (!sourceUrl) {
        throw new WorkflowValidationError("Background removal requires a source image URL", {
          field: "images",
        });
      }
      const trimmedPrompt = typeof inputs.prompt === "string" ? inputs.prompt.trim() : "";
      const includePrompt = hasPromptParam && trimmedPrompt.length > 0;
      const params = {
        ...baseParams,
        input_image: sourceUrl,
        ...(includePrompt ? { prompt: trimmedPrompt } : {}),
      };
      delete params.images;
      if (!includePrompt) {
        delete params.prompt;
      }

      const res = await invokeModelGeneration({
        model: inputs.model,
        ...(includePrompt ? { prompt: trimmedPrompt } : {}),
        params,
        ctx,
      });

      const { url, assets } = extractImageOutput(res, inputs.model, "Provider returned no image URL");
      return {
        status: "success",
        image_url: url,
        assets,
        metadata: {
          model: inputs.model,
          ...(res?.metadata || {}),
        },
      };
    }

    const rawPrompt = typeof inputs.prompt === "string" ? inputs.prompt : "";
    const trimmedPrompt = rawPrompt.trim();
    if (isPromptRequired && !trimmedPrompt) {
      throw new WorkflowValidationError("prompt is required for base.image_generate", { field: "prompt" });
    }

    const includePrompt = hasPromptParam && trimmedPrompt.length > 0;
    const params = {
      ...normalizeParameters(inputs.parameters),
      ...(includePrompt ? { prompt: rawPrompt } : {}),
    };
    if (!includePrompt) {
      delete params.prompt;
    }

    const cappedImages = attachSchemaAwareImages(params, images, inputs.model, schema);

    if (operation === "edit") {
      const hasEditSource =
        cappedImages.some(isValidImageUrl) ||
        hasValidImagesParam(params) ||
        hasValidInputImageParam(params);
      if (!hasEditSource) {
        throw new WorkflowValidationError("Edit image generation requires a source image URL", {
          field: "images",
        });
      }
    }

    const res = await invokeModelGeneration({
      model: inputs.model,
      ...(includePrompt ? { prompt: rawPrompt } : {}),
      params,
      references: cappedImages,
      ctx,
    });

    const { url, assets } = extractImageOutput(res, inputs.model, "Provider returned no image URL");

    return {
      status: "success",
      image_url: url,
      assets,
      metadata: {
        model: inputs.model,
        ...(res?._internal?.provider ? { provider: res._internal.provider } : {}),
        ...(res?.metadata || {}),
      },
    };
  },
};

export default ImageGenerateNode;
