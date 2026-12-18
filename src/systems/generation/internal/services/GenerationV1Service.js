/**
 * GenerationV1Service
 * @owns System 1: Generation — unified headless /v1/generations async intake, hold-first two-phase billing, inspection, keyset pagination, and cancellation.
 *
 * Clean Architecture Boundaries:
 *   - Zero `#workspace/tools` import (Rule R14): accepts injected `resolveProjectId` IoC callback.
 *   - Zero Express or Supabase imports (Rules R12, R13).
 *   - Strictly hold-first billing: reserves credits BEFORE any writes to `assets`, `media`, or `generations`.
 *   - Compensates synchronously on DB or BullMQ dispatch failure (rolling back hold + failing placeholder/generation).
 *   - DB idempotency defense-in-depth on Postgres `23505` `(user_id, idempotency_key)` conflicts.
 */

import { randomUUID } from "node:crypto";
import {
  AppError,
  ValidationError,
  createLogger,
  envConfig,
  calculateAspectRatio,
  parsePaginationParams,
  normalizeErrorCode,
} from "#shared";
import { redisConnection } from "#shared/redis";
import {
  reserveCredits as defaultReserveCredits,
  rollbackCredits as defaultRollbackCredits,
  BillingInsufficientFundsError,
} from "#billing/tools";
import {
  verifyInput as defaultVerifyWorkflowInput,
  calculateCost as defaultCalculateWorkflowCost,
} from "#workflow-engine/tools";
import {
  assertOwns as defaultAssertOwns,
  assertOwnsAny as defaultAssertOwnsAny,
  toMediaIdList,
} from "#identity/tools";
import {
  getModelSchema,
  getCatalog,
  validateModelInputs as defaultValidateModelInputs,
  ModelsNotFoundError,
} from "#models/tools";
import {
  createAssetPlaceholderAtomic,
  appendMediaToAsset,
  resolveMediaMetadata,
  assertAllowedMediaType,
  getAssetById,
  getAssetPrimaryMedia,
} from "#media/tools";
import {
  IMAGE_EDIT_MODELS,
  DEFAULT_REMOVE_BACKGROUND_MODEL,
  extractInlineEntityIds,
  assertNoRawUrls,
  parseRelightRequest,
  parseAnglesRequest,
  parseImageEditRequest,
} from "./imageEditContract.js";
import { MEDIA_PARAM_KEYS } from "./GenerationRequestService.js";
import { GenerationNotFoundError } from "../errors.js";

const logger = createLogger("generation_v1_service");

export const GENERATION_OPERATIONS = Object.freeze([
  "generate",
  "edit",
  "remove_background",
  "upscale",
  "motion_control",
  "image_layers",
  "ads_studio",
  "cinema_studio",
  "relight",
  "angles",
  "image_edit",
  "character_sheet",
]);

export const GENERATION_STATUSES = Object.freeze([
  "queued",
  "processing",
  "succeeded",
  "failed",
  "canceled",
]);

export const GENERATION_MODALITIES = Object.freeze(["image", "video"]);

export const DEFAULT_WEBHOOK_EVENTS = Object.freeze([
  "generation.completed",
  "generation.failed",
]);

export const ALLOWED_WEBHOOK_EVENTS = Object.freeze([
  "generation.queued",
  "generation.processing",
  "generation.completed",
  "generation.failed",
  "generation.canceled",
]);

const OPERATION_SET = new Set(GENERATION_OPERATIONS);
const STATUS_SET = new Set(GENERATION_STATUSES);
const MODALITY_SET = new Set(GENERATION_MODALITIES);
const WEBHOOK_EVENT_SET = new Set(ALLOWED_WEBHOOK_EVENTS);
const GUIDED_STUDIO_OPERATIONS = new Set(["relight", "angles", "image_edit"]);
const INACTIVE_MODEL_STATUSES = new Set(["maintenance", "deprecated", "disabled"]);
const VIDEO_TASKS = new Set([
  "video_generation",
  "video_edit",
  "video_upscale",
  "motion_control",
  "cinema_studio",
]);
const ARRAY_MEDIA_PARAM_KEYS = ["images", "reference_images", "reference_videos", "audio_urls"];
const SECRET_PARAM_PATTERN = /secret|token|password|auth|bearer|api[_-]?key/i;
const CLIENT_BATCH_KEYS = new Set(["count", "outputCount", "output_count", "batch_size"]);
const RAW_HTTP_URL_REGEX = /https?:\/\//i;
const EDITABLE_CONTAINER_SOURCE_TYPES = new Set(["GENERATION", "UPLOAD", "IMAGE", "VIDEO"]);
const EDIT_LOCK_TTL_MS = 15_000;
const RELEASE_LOCK_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

const IMAGE_MEDIA_PARAMETERS = Object.freeze(["input_image", "images", "reference_images", "mask"]);
const VIDEO_MEDIA_PARAMETERS = Object.freeze([
  "input_image",
  "last_frame",
  "input_video",
  "images",
  "reference_images",
  "reference_videos",
  "reference_video",
  "audio_urls",
]);

// Declarative V3 blueprints for specialized model tasks whose allowedTasks differ
// from image-generation-v3 / video-generation-v3 (zero edits to workflow-engine per Rule R18).
const SPECIALIZED_V3_BLUEPRINTS = Object.freeze({
  "image-upscale-v3": Object.freeze({
    id: "image-upscale-v3",
    name: "Image Upscale V3",
    version: "3.0.0",
    category: "image",
    requiredInputs: Object.freeze([]),
    rules: Object.freeze({
      allowedTasks: Object.freeze(["image_upscale"]),
      allowClientModelSelection: true,
      allowSystemOnlyModels: false,
      promptPolicy: "schema",
      mediaParameters: IMAGE_MEDIA_PARAMETERS,
      maxOutputs: 1,
    }),
    nodes: [
      {
        id: "resolve_refs",
        type: "base.resolve_references",
        inputs: {
          prompt: { fromInput: "prompt", default: "" },
          media_id: { fromInput: "source_image_url" },
          references: { fromInput: "references", default: [] },
          parameters: { fromInput: "parameters", default: {} },
          mediaParameters: IMAGE_MEDIA_PARAMETERS,
          allowedMediaTypes: ["image"],
          verify_ownership: { fromInput: "verify_ownership", default: true },
        },
      },
      {
        id: "generate_image",
        type: "base.image_generate",
        inputs: {
          model: { fromInput: "model" },
          prompt: { fromInput: "prompt", default: "" },
          images: { fromNode: "resolve_refs", output: "reference_urls" },
          parameters: { fromNode: "resolve_refs", output: "resolved_parameters" },
        },
      },
      {
        id: "save_media",
        type: "base.save_media",
        inputs: {
          media_id: { fromInput: "media_id" },
          asset_url: { fromNode: "generate_image", output: "image_url" },
          final_prompt: { fromInput: "prompt", default: "" },
          metadata: { fromNode: "generate_image", output: "metadata" },
          media_role: "output",
          save_type: "workflow_output",
        },
      },
    ],
  }),

  "video-upscale-v3": Object.freeze({
    id: "video-upscale-v3",
    name: "Video Upscale V3",
    version: "3.0.0",
    category: "video",
    requiredInputs: Object.freeze([]),
    rules: Object.freeze({
      allowedTasks: Object.freeze(["video_upscale"]),
      allowClientModelSelection: true,
      allowSystemOnlyModels: false,
      promptPolicy: "schema",
      mediaParameters: VIDEO_MEDIA_PARAMETERS,
      maxOutputs: 1,
    }),
    nodes: [
      {
        id: "resolve_refs",
        type: "base.resolve_references",
        inputs: {
          prompt: { fromInput: "prompt", default: "" },
          references: { fromInput: "references", default: [] },
          parameters: { fromInput: "parameters", default: {} },
          mediaParameters: VIDEO_MEDIA_PARAMETERS,
          input_video_url: { fromInput: "input_video_url" },
          verify_ownership: { fromInput: "verify_ownership", default: true },
        },
      },
      {
        id: "generate_video",
        type: "base.video_generate",
        inputs: {
          model: { fromInput: "model" },
          prompt: { fromInput: "prompt", default: "" },
          input_video_url: { fromNode: "resolve_refs", output: "input_video_url" },
          references: { fromNode: "resolve_refs", output: "reference_urls" },
          parameters: { fromNode: "resolve_refs", output: "resolved_parameters" },
        },
      },
      {
        id: "save_media",
        type: "base.save_media",
        inputs: {
          media_id: { fromInput: "media_id" },
          asset_url: { fromNode: "generate_video", output: "video_url" },
          final_prompt: { fromInput: "prompt", default: "" },
          metadata: { fromNode: "generate_video", output: "metadata" },
          media_role: "output",
          save_type: "video_output",
        },
      },
    ],
  }),

  "motion-control-v3": Object.freeze({
    id: "motion-control-v3",
    name: "Motion Control V3",
    version: "3.0.0",
    category: "video",
    requiredInputs: Object.freeze([]),
    rules: Object.freeze({
      allowedTasks: Object.freeze(["motion_control"]),
      allowClientModelSelection: true,
      allowSystemOnlyModels: false,
      promptPolicy: "schema",
      mediaParameters: VIDEO_MEDIA_PARAMETERS,
      maxOutputs: 1,
    }),
    nodes: [
      {
        id: "resolve_refs",
        type: "base.resolve_references",
        inputs: {
          prompt: { fromInput: "prompt", default: "" },
          references: { fromInput: "references", default: [] },
          characters: { fromInput: "characters", default: [] },
          elements: { fromInput: "elements", default: [] },
          parameters: { fromInput: "parameters", default: {} },
          mediaParameters: VIDEO_MEDIA_PARAMETERS,
          start_image_url: { fromInput: "start_image_url" },
          input_video_url: { fromInput: "input_video_url" },
          verify_ownership: { fromInput: "verify_ownership", default: true },
        },
      },
      {
        id: "generate_video",
        type: "base.video_generate",
        inputs: {
          model: { fromInput: "model" },
          prompt: { fromNode: "resolve_refs", output: "prepared_prompt" },
          start_image_url: { fromNode: "resolve_refs", output: "start_image_url" },
          input_video_url: { fromNode: "resolve_refs", output: "input_video_url" },
          references: { fromNode: "resolve_refs", output: "reference_urls" },
          parameters: { fromNode: "resolve_refs", output: "resolved_parameters" },
        },
      },
      {
        id: "save_media",
        type: "base.save_media",
        inputs: {
          media_id: { fromInput: "media_id" },
          asset_url: { fromNode: "generate_video", output: "video_url" },
          final_prompt: { fromNode: "resolve_refs", output: "prepared_prompt" },
          metadata: { fromNode: "generate_video", output: "metadata" },
          media_role: "output",
          save_type: "video_output",
        },
      },
    ],
  }),

  "image-layers-v3": Object.freeze({
    id: "image-layers-v3",
    name: "Image Layers V3",
    version: "3.0.0",
    category: "image",
    requiredInputs: Object.freeze([]),
    rules: Object.freeze({
      allowedTasks: Object.freeze(["image_layers"]),
      allowClientModelSelection: true,
      allowSystemOnlyModels: false,
      promptPolicy: "schema",
      mediaParameters: IMAGE_MEDIA_PARAMETERS,
      maxOutputs: 1,
    }),
    nodes: [
      {
        id: "resolve_refs",
        type: "base.resolve_references",
        inputs: {
          prompt: { fromInput: "prompt", default: "" },
          media_id: { fromInput: "source_image_url" },
          references: { fromInput: "references", default: [] },
          parameters: { fromInput: "parameters", default: {} },
          mediaParameters: IMAGE_MEDIA_PARAMETERS,
          allowedMediaTypes: ["image"],
          verify_ownership: { fromInput: "verify_ownership", default: true },
        },
      },
      {
        id: "generate_image",
        type: "base.image_generate",
        inputs: {
          model: { fromInput: "model" },
          prompt: { fromNode: "resolve_refs", output: "prepared_prompt" },
          images: { fromNode: "resolve_refs", output: "reference_urls" },
          parameters: { fromNode: "resolve_refs", output: "resolved_parameters" },
        },
      },
      {
        id: "save_media",
        type: "base.save_media",
        inputs: {
          media_id: { fromInput: "media_id" },
          asset_url: { fromNode: "generate_image", output: "image_url" },
          final_prompt: { fromNode: "resolve_refs", output: "prepared_prompt" },
          metadata: { fromNode: "generate_image", output: "metadata" },
          media_role: "output",
          save_type: "workflow_output",
        },
      },
    ],
  }),

  "ads-studio-v3": Object.freeze({
    id: "ads-studio-v3",
    name: "Ads Studio V3",
    version: "3.0.0",
    category: "image",
    requiredInputs: Object.freeze(["prompt"]),
    rules: Object.freeze({
      allowedTasks: Object.freeze(["ads_studio"]),
      allowClientModelSelection: true,
      allowSystemOnlyModels: false,
      promptPolicy: "schema",
      mediaParameters: IMAGE_MEDIA_PARAMETERS,
      maxOutputs: 1,
    }),
    nodes: [
      {
        id: "resolve_refs",
        type: "base.resolve_references",
        inputs: {
          prompt: { fromInput: "prompt" },
          references: { fromInput: "references", default: [] },
          characters: { fromInput: "characters", default: [] },
          elements: { fromInput: "elements", default: [] },
          parameters: { fromInput: "parameters", default: {} },
          mediaParameters: IMAGE_MEDIA_PARAMETERS,
          allowedMediaTypes: ["image"],
          verify_ownership: { fromInput: "verify_ownership", default: true },
        },
      },
      {
        id: "llm_process",
        type: "base.llm",
        inputs: {
          prompt: { fromNode: "resolve_refs", output: "prepared_prompt" },
          skills: ["system-safety", "translate", "image-generation"],
          timeout_ms: 15000,
        },
      },
      {
        id: "generate_image",
        type: "base.image_generate",
        inputs: {
          model: { fromInput: "model" },
          prompt: { fromNode: "llm_process", output: "text" },
          images: { fromNode: "resolve_refs", output: "reference_urls" },
          parameters: { fromNode: "resolve_refs", output: "resolved_parameters" },
        },
      },
      {
        id: "save_media",
        type: "base.save_media",
        inputs: {
          media_id: { fromInput: "media_id" },
          asset_url: { fromNode: "generate_image", output: "image_url" },
          final_prompt: { fromNode: "llm_process", output: "text" },
          metadata: { fromNode: "generate_image", output: "metadata" },
          media_role: "output",
          save_type: "workflow_output",
        },
      },
    ],
  }),

  "cinema-studio-v3": Object.freeze({
    id: "cinema-studio-v3",
    name: "Cinema Studio V3",
    version: "3.0.0",
    category: "video",
    requiredInputs: Object.freeze(["prompt"]),
    rules: Object.freeze({
      allowedTasks: Object.freeze(["cinema_studio"]),
      allowClientModelSelection: true,
      allowSystemOnlyModels: false,
      promptPolicy: "schema",
      mediaParameters: VIDEO_MEDIA_PARAMETERS,
      maxOutputs: 1,
    }),
    nodes: [
      {
        id: "resolve_refs",
        type: "base.resolve_references",
        inputs: {
          prompt: { fromInput: "prompt" },
          references: { fromInput: "references", default: [] },
          characters: { fromInput: "characters", default: [] },
          elements: { fromInput: "elements", default: [] },
          parameters: { fromInput: "parameters", default: {} },
          mediaParameters: VIDEO_MEDIA_PARAMETERS,
          start_image_url: { fromInput: "start_image_url" },
          end_image_url: { fromInput: "end_image_url" },
          input_video_url: { fromInput: "input_video_url" },
          verify_ownership: { fromInput: "verify_ownership", default: true },
        },
      },
      {
        id: "llm_process",
        type: "base.llm",
        inputs: {
          prompt: { fromNode: "resolve_refs", output: "prepared_prompt" },
          skills: ["system-safety", "translate", "video-generation"],
          timeout_ms: 15000,
        },
      },
      {
        id: "generate_video",
        type: "base.video_generate",
        inputs: {
          model: { fromInput: "model" },
          prompt: { fromNode: "llm_process", output: "text" },
          start_image_url: { fromNode: "resolve_refs", output: "start_image_url" },
          end_image_url: { fromNode: "resolve_refs", output: "end_image_url" },
          input_video_url: { fromNode: "resolve_refs", output: "input_video_url" },
          references: { fromNode: "resolve_refs", output: "reference_urls" },
          parameters: { fromNode: "resolve_refs", output: "resolved_parameters" },
        },
      },
      {
        id: "save_media",
        type: "base.save_media",
        inputs: {
          media_id: { fromInput: "media_id" },
          asset_url: { fromNode: "generate_video", output: "video_url" },
          final_prompt: { fromNode: "llm_process", output: "text" },
          metadata: { fromNode: "generate_video", output: "metadata" },
          media_role: "output",
          save_type: "video_output",
        },
      },
    ],
  }),

  "video-edit-v3": Object.freeze({
    id: "video-edit-v3",
    name: "Video Edit V3",
    version: "3.0.0",
    category: "video",
    requiredInputs: Object.freeze([]),
    rules: Object.freeze({
      allowedTasks: Object.freeze(["video_edit"]),
      allowClientModelSelection: true,
      allowSystemOnlyModels: false,
      promptPolicy: "schema",
      mediaParameters: VIDEO_MEDIA_PARAMETERS,
      maxOutputs: 1,
    }),
    nodes: [
      {
        id: "resolve_refs",
        type: "base.resolve_references",
        inputs: {
          prompt: { fromInput: "prompt", default: "" },
          references: { fromInput: "references", default: [] },
          characters: { fromInput: "characters", default: [] },
          elements: { fromInput: "elements", default: [] },
          parameters: { fromInput: "parameters", default: {} },
          mediaParameters: VIDEO_MEDIA_PARAMETERS,
          input_video_url: { fromInput: "input_video_url" },
          verify_ownership: { fromInput: "verify_ownership", default: true },
        },
      },
      {
        id: "generate_video",
        type: "base.video_generate",
        inputs: {
          model: { fromInput: "model" },
          prompt: { fromNode: "resolve_refs", output: "prepared_prompt" },
          input_video_url: { fromNode: "resolve_refs", output: "input_video_url" },
          references: { fromNode: "resolve_refs", output: "reference_urls" },
          parameters: { fromNode: "resolve_refs", output: "resolved_parameters" },
        },
      },
      {
        id: "save_media",
        type: "base.save_media",
        inputs: {
          media_id: { fromInput: "media_id" },
          asset_url: { fromNode: "generate_video", output: "video_url" },
          final_prompt: { fromNode: "resolve_refs", output: "prepared_prompt" },
          metadata: { fromNode: "generate_video", output: "metadata" },
          media_role: "output",
          save_type: "video_output",
        },
      },
    ],
  }),
});

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function createValidationError(message, { code = "invalid_parameter", param = null, statusCode = 400 } = {}) {
  const err = new ValidationError(code, message, {
    statusCode,
    context: param ? { param } : {},
  });
  err.code = code;
  if (param) err.param = param;
  return err;
}

function createModelNotFoundError(modelId) {
  const err = new AppError("model_not_found", `Model "${modelId}" was not found.`, {
    statusCode: 404,
    category: "USER_FAULT",
    retryable: false,
    context: { param: "model", model: modelId },
  });
  err.code = "model_not_found";
  err.param = "model";
  return err;
}

function createQueueDispatchError(message = "Generation service is temporarily unavailable. Please try again shortly.") {
  const err = new AppError("queue_dispatch_failed", message, {
    statusCode: 503,
    category: "UPSTREAM_FAULT",
    retryable: true,
    context: { retry_after: 5 },
  });
  err.code = "queue_dispatch_failed";
  err.retryAfter = 5;
  return err;
}

function createInsufficientCreditsError(required, available) {
  const reqNum = Number(required) || 0;
  const availNum = Number(available) || 0;
  const shortfall = Math.max(0, reqNum - availNum);
  const err = new AppError(
    "insufficient_credits",
    `Insufficient credits: ${reqNum} required, ${availNum} available.`,
    {
      statusCode: 402,
      category: "BILLING_FAULT",
      retryable: false,
      context: {
        required_credits: reqNum,
        available_credits: availNum,
        shortfall_credits: shortfall,
        currency: "credits",
      },
    }
  );
  err.code = "insufficient_credits";
  err.details = {
    required_credits: reqNum,
    available_credits: availNum,
    shortfall_credits: shortfall,
    currency: "credits",
  };
  return err;
}

function defaultGetModel(modelId) {
  if (!modelId || typeof modelId !== "string" || !modelId.trim()) {
    return null;
  }
  let schema;
  try {
    schema = getModelSchema(modelId.trim());
  } catch (err) {
    if (err instanceof ModelsNotFoundError || err?.statusCode === 404) {
      return null;
    }
    throw err;
  }
  if (!schema) return null;

  let isSystemOnly = false;
  try {
    const systemModels = getCatalog({ systemOnly: true });
    isSystemOnly = Array.isArray(systemModels) && systemModels.some((m) => m.id === schema.id);
  } catch {
    isSystemOnly = false;
  }

  return {
    ...schema,
    systemOnly: isSystemOnly,
    visibility: isSystemOnly ? "internal" : "public",
  };
}

function inferOperationFromModel(model, { hasAssetId = false } = {}) {
  const tasks = Array.isArray(model?.tasks) ? model.tasks : [];
  if (tasks.includes("remove_background") || model?.domain === "remove_background") {
    return "remove_background";
  }
  if (tasks.includes("image_upscale") || tasks.includes("video_upscale") || model?.domain === "upscale") {
    return "upscale";
  }
  if (tasks.includes("motion_control")) {
    return "motion_control";
  }
  if (tasks.includes("image_layers")) {
    return "image_layers";
  }
  if (tasks.includes("ads_studio")) {
    return "ads_studio";
  }
  if (tasks.includes("cinema_studio")) {
    return "cinema_studio";
  }
  if (tasks.includes("video_edit")) {
    return "edit";
  }
  if (tasks.includes("video_generation") || model?.domain === "video") {
    return "generate";
  }
  if (tasks.includes("image_generation") || model?.domain === "image") {
    return hasAssetId ? "edit" : "generate";
  }
  return "generate";
}

function inferModality(operation, model) {
  if (
    operation === "relight" ||
    operation === "angles" ||
    operation === "image_edit" ||
    operation === "remove_background" ||
    operation === "character_sheet" ||
    operation === "image_layers" ||
    operation === "ads_studio"
  ) {
    return "image";
  }
  if (operation === "motion_control" || operation === "cinema_studio") {
    return "video";
  }
  const tasks = Array.isArray(model?.tasks) ? model.tasks : [];
  if (
    model?.domain === "video" ||
    model?.modalities?.output?.includes("video") ||
    tasks.some((t) => VIDEO_TASKS.has(t))
  ) {
    return "video";
  }
  return "image";
}

function resolveAllowedTasksForOperation(operation) {
  switch (operation) {
    case "generate":
      return ["image_generation", "video_generation"];
    case "edit":
      return ["image_generation", "video_edit"];
    case "remove_background":
      return ["remove_background"];
    case "upscale":
      return ["image_upscale", "video_upscale"];
    case "motion_control":
      return ["motion_control"];
    case "image_layers":
      return ["image_layers"];
    case "ads_studio":
      return ["ads_studio"];
    case "cinema_studio":
      return ["cinema_studio"];
    default:
      return null;
  }
}

function resolveWorkflowTarget(operation, modality, { isGuidedImageEdit = false } = {}) {
  switch (operation) {
    case "relight":
      return { target: "image-relight-v3", workflowId: "image-relight-v3", stepId: "image_relight" };
    case "angles":
      return { target: "image-angles-v3", workflowId: "image-angles-v3", stepId: "image_angles" };
    case "image_edit":
      return { target: "image-edit-v3", workflowId: "image-edit-v3", stepId: "image_edit" };
    case "character_sheet":
      return { target: "character-sheet-v3", workflowId: "character-sheet-v3", stepId: "image_generation" };
    case "remove_background":
      return {
        target: "image-remove-background-v3",
        workflowId: "image-remove-background-v3",
        stepId: "image_remove_background",
      };
    case "upscale":
      return modality === "video"
        ? {
            target: SPECIALIZED_V3_BLUEPRINTS["video-upscale-v3"],
            workflowId: "video-upscale-v3",
            stepId: "video_upscale",
          }
        : {
            target: SPECIALIZED_V3_BLUEPRINTS["image-upscale-v3"],
            workflowId: "image-upscale-v3",
            stepId: "image_upscale",
          };
    case "motion_control":
      return {
        target: SPECIALIZED_V3_BLUEPRINTS["motion-control-v3"],
        workflowId: "motion-control-v3",
        stepId: "motion_control",
      };
    case "image_layers":
      return {
        target: SPECIALIZED_V3_BLUEPRINTS["image-layers-v3"],
        workflowId: "image-layers-v3",
        stepId: "image_layers",
      };
    case "ads_studio":
      return {
        target: SPECIALIZED_V3_BLUEPRINTS["ads-studio-v3"],
        workflowId: "ads-studio-v3",
        stepId: "ads_studio",
      };
    case "cinema_studio":
      return {
        target: SPECIALIZED_V3_BLUEPRINTS["cinema-studio-v3"],
        workflowId: "cinema-studio-v3",
        stepId: "cinema_studio",
      };
    case "edit":
      if (isGuidedImageEdit) {
        return { target: "image-edit-v3", workflowId: "image-edit-v3", stepId: "image_edit" };
      }
      if (modality === "video") {
        return {
          target: SPECIALIZED_V3_BLUEPRINTS["video-edit-v3"],
          workflowId: "video-edit-v3",
          stepId: "video_edit",
        };
      }
      return { target: "image-generation-v3", workflowId: "image-generation-v3", stepId: "image_edit" };
    case "generate":
    default:
      return modality === "video"
        ? { target: "video-generation-v3", workflowId: "video-generation-v3", stepId: "video_generation" }
        : { target: "image-generation-v3", workflowId: "image-generation-v3", stepId: "image_generation" };
  }
}

function validateWebhookUrl(rawWebhookUrl) {
  if (rawWebhookUrl === undefined || rawWebhookUrl === null || rawWebhookUrl === "") {
    return null;
  }
  if (typeof rawWebhookUrl !== "string") {
    throw createValidationError("webhook_url must be a valid HTTPS URL.", { param: "webhook_url" });
  }
  const trimmed = rawWebhookUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createValidationError("webhook_url must be a valid HTTPS URL.", { param: "webhook_url" });
  }
  if (parsed.protocol !== "https:") {
    throw createValidationError("webhook_url must use the https:// scheme.", { param: "webhook_url" });
  }
  return trimmed;
}

function validateWebhookEvents(rawWebhookEvents) {
  if (rawWebhookEvents === undefined || rawWebhookEvents === null) {
    return [...DEFAULT_WEBHOOK_EVENTS];
  }
  if (!Array.isArray(rawWebhookEvents) || rawWebhookEvents.length === 0) {
    throw createValidationError("webhook_events must be a non-empty array of supported event names.", {
      param: "webhook_events",
    });
  }
  const normalized = [];
  for (const evt of rawWebhookEvents) {
    if (typeof evt !== "string" || !WEBHOOK_EVENT_SET.has(evt.trim())) {
      throw createValidationError(
        `Unsupported webhook event "${String(evt)}". Allowed: ${ALLOWED_WEBHOOK_EVENTS.join(", ")}.`,
        { param: "webhook_events" }
      );
    }
    const clean = evt.trim();
    if (!normalized.includes(clean)) {
      normalized.push(clean);
    }
  }
  return normalized;
}

function formatGenerationOutputDto(media, { assetId = null, modality = null, versionNumber = null } = {}) {
  const meta = media?.metadata && typeof media.metadata === "object" ? media.metadata : {};
  const width = media.width !== undefined && media.width !== null ? Number(media.width) : (meta.width ?? null);
  const height = media.height !== undefined && media.height !== null ? Number(media.height) : (meta.height ?? null);
  const aspectRatio =
    media.aspect_ratio ??
    meta.aspect_ratio ??
    media.generation_config?.aspect_ratio ??
    (width && height ? calculateAspectRatio(width, height) : null);

  return {
    media_id: media.id,
    asset_id: assetId ?? null,
    url: media.url,
    media_type: media.media_type ?? modality ?? null,
    mime_type: media.mime_type ?? null,
    width: Number.isFinite(width) ? width : null,
    height: Number.isFinite(height) ? height : null,
    aspect_ratio: aspectRatio ?? null,
    file_size: media.file_size !== undefined && media.file_size !== null ? Number(media.file_size) : null,
    version_number:
      versionNumber !== null && versionNumber !== undefined
        ? Number(versionNumber)
        : (media.version_number ?? media.versionNumber ?? null),
    duration_ms:
      media.duration_ms !== undefined && media.duration_ms !== null
        ? Number(media.duration_ms)
        : (meta.duration_ms !== undefined && meta.duration_ms !== null ? Number(meta.duration_ms) : null),
    thumbnail_url: media.thumbnail_url ?? meta.thumbnail_url ?? null,
  };
}

function computeTiming(row) {
  const createdAt = row.created_at ?? null;
  const startedAt = row.started_at ?? null;
  const completedAt = row.completed_at ?? null;

  const createdMs = createdAt ? Date.parse(createdAt) : NaN;
  const startedMs = startedAt ? Date.parse(startedAt) : NaN;
  const completedMs = completedAt ? Date.parse(completedAt) : NaN;

  const queueMs =
    Number.isFinite(createdMs) && Number.isFinite(startedMs) ? Math.max(0, startedMs - createdMs) : null;
  const executionMs =
    Number.isFinite(startedMs) && Number.isFinite(completedMs) ? Math.max(0, completedMs - startedMs) : null;
  const totalMs =
    Number.isFinite(createdMs) && Number.isFinite(completedMs) ? Math.max(0, completedMs - createdMs) : null;

  return {
    created_at: createdAt,
    started_at: startedAt,
    completed_at: completedAt,
    queue_ms: queueMs,
    execution_ms: executionMs,
    total_ms: totalMs,
  };
}

function buildUsage(row) {
  const creditsHeld = Number(row.credits_held ?? 0);
  const creditsCharged = Number(row.credits_charged ?? 0);
  const refunded = row.status === "failed" || row.status === "canceled";
  return {
    credits_held: creditsHeld,
    credits_charged: creditsCharged,
    ...(refunded ? { credits_refunded: creditsHeld } : {}),
    currency: "credits",
  };
}

function buildError(row) {
  if (row.status !== "failed") return null;
  return {
    code: normalizeErrorCode(row.error_code) || "generation_failed",
    message: row.error_message || "Generation failed.",
    retryable: false,
  };
}

export class GenerationV1Service {
  /**
   * @param {Object} deps
   * @param {Object} [deps.db]
   * @param {Object} [deps.generationRepo]
   * @param {Object} [deps.workflowDispatcher]
   * @param {Object|null} [deps.folderService]
   * @param {Function|null} [deps.resolveProjectId] - IoC callback resolving optional/"default" project_id (Rule R14)
   * @param {Function} [deps.reserveCredits]
   * @param {Function} [deps.rollbackCredits]
   * @param {Object|null} [deps.failedOpsService]
   * @param {Function} [deps.calculateWorkflowCost]
   * @param {Function} [deps.verifyWorkflowInput]
   * @param {Function} [deps.assertOwns]
   * @param {Function} [deps.assertOwnsAny]
   * @param {Function} [deps.getModel]
   * @param {Function} [deps.validateModelInputs]
   * @param {Function} [deps.createPlaceholder]
   * @param {Function} [deps.appendMedia]
   * @param {Object|null} [deps.redis]
   */
  constructor({
    db = {},
    generationRepo = null,
    workflowDispatcher = null,
    folderService = null,
    resolveProjectId = null,
    reserveCredits = defaultReserveCredits,
    rollbackCredits = defaultRollbackCredits,
    failedOpsService = null,
    calculateWorkflowCost = defaultCalculateWorkflowCost,
    verifyWorkflowInput = defaultVerifyWorkflowInput,
    assertOwns = defaultAssertOwns,
    assertOwnsAny = defaultAssertOwnsAny,
    getModel = defaultGetModel,
    validateModelInputs = defaultValidateModelInputs,
    createPlaceholder = createAssetPlaceholderAtomic,
    appendMedia = appendMediaToAsset,
    redis = undefined,
  } = {}) {
    this.db = db;
    this.generationRepo = generationRepo || db?.generations || null;
    this.workflowDispatcher = workflowDispatcher;
    this.folderService = folderService;
    this.resolveProjectId = typeof resolveProjectId === "function" ? resolveProjectId : null;
    this.reserveCredits = reserveCredits;
    this.rollbackCredits = rollbackCredits;
    this.failedOpsService = failedOpsService;
    this.calculateWorkflowCost = calculateWorkflowCost;
    this.verifyWorkflowInput = verifyWorkflowInput;
    this.assertOwns = assertOwns;
    this.assertOwnsAny = assertOwnsAny;
    this.getModel = typeof getModel === "function" ? getModel : defaultGetModel;
    this.validateModelInputs = validateModelInputs;
    this.createPlaceholder = createPlaceholder;
    this.appendMedia = appendMedia;
    this.redis = redis !== undefined ? redis : (envConfig.isTest ? null : redisConnection);
    this._inFlightEditAssets = new Set();
  }

  _requireGenerationRepo() {
    if (!this.generationRepo) {
      throw new AppError("GENERATION_CONFIGURATION_ERROR", "GenerationRepository is not configured.", {
        statusCode: 500,
      });
    }
    return this.generationRepo;
  }

  _requireWorkflowDispatcher() {
    if (!this.workflowDispatcher || typeof this.workflowDispatcher.dispatch !== "function") {
      throw new AppError("GENERATION_CONFIGURATION_ERROR", "WorkflowDispatchService is not configured.", {
        statusCode: 500,
      });
    }
    return this.workflowDispatcher;
  }

  _resolvePublicModel(rawModelId) {
    const trimmed = typeof rawModelId === "string" ? rawModelId.trim() : "";
    if (!trimmed) {
      throw createValidationError("model is required.", { param: "model" });
    }

    let model = null;
    try {
      model = this.getModel(trimmed);
    } catch (err) {
      if (err instanceof ModelsNotFoundError || err?.statusCode === 404) {
        throw createModelNotFoundError(trimmed);
      }
      throw err;
    }

    if (!model || model.systemOnly === true || model.visibility === "internal") {
      throw createModelNotFoundError(trimmed);
    }

    const status = String(model.status || "active").trim().toLowerCase();
    if (INACTIVE_MODEL_STATUSES.has(status)) {
      throw createValidationError(
        `Model "${model.id || trimmed}" is currently ${status} and unavailable.`,
        { code: "model_unavailable", param: "model" }
      );
    }

    return model;
  }

  _canonicalizeModelIdSafe(rawModelId) {
    const trimmed = typeof rawModelId === "string" ? rawModelId.trim() : "";
    if (!trimmed) return "";
    try {
      const m = this.getModel(trimmed);
      return m?.id || trimmed;
    } catch {
      return trimmed;
    }
  }

  _parseNonUrlResourceIds(rawList, fieldName) {
    const sanitized = [];
    for (const id of toMediaIdList(rawList)) {
      if (RAW_HTTP_URL_REGEX.test(id)) {
        throw createValidationError(
          `Direct URLs are not permitted in ${fieldName}. Use resource IDs only.`,
          { code: "direct_url_not_allowed", param: fieldName }
        );
      }
      if (!sanitized.includes(id)) {
        sanitized.push(id);
      }
    }
    return sanitized;
  }

  _filterClientParams(rawParams, extraStripKeys = []) {
    const blocked = extraStripKeys.length > 0 ? new Set([...CLIENT_BATCH_KEYS, ...extraStripKeys]) : CLIENT_BATCH_KEYS;
    const filtered = {};
    for (const [k, v] of Object.entries(rawParams || {})) {
      if (!SECRET_PARAM_PATTERN.test(k) && !blocked.has(k)) {
        filtered[k] = v;
      }
    }
    return filtered;
  }

  async _resolveProjectIdForWrite({ userId, projectId = null, folderId = null }) {
    const cleanProjectId = typeof projectId === "string" ? projectId.trim() : "";
    const cleanFolderId = typeof folderId === "string" ? folderId.trim() : "";

    if (!cleanProjectId || cleanProjectId === "default") {
      if (this.resolveProjectId) {
        const resolved = await this.resolveProjectId({
          userId,
          projectId: cleanProjectId || null,
          folderId: cleanFolderId || null,
        });
        const id = typeof resolved === "string" ? resolved : resolved?.id;
        if (!id) {
          throw new AppError("PROJECT_RESOLUTION_FAILED", "Failed to resolve project for generation.", {
            statusCode: 500,
          });
        }
        return id;
      }
      throw createValidationError("project_id is required when resolveProjectId is not configured.", {
        param: "project_id",
      });
    }

    if (this.resolveProjectId) {
      const resolved = await this.resolveProjectId({
        userId,
        projectId: cleanProjectId,
        folderId: cleanFolderId || null,
      });
      const id = typeof resolved === "string" ? resolved : resolved?.id;
      if (id) return id;
    }

    await this.assertOwns("project", cleanProjectId, userId);
    return cleanProjectId;
  }

  async _resolveProjectIdForList({ userId, projectId = null }) {
    const cleanProjectId = typeof projectId === "string" ? projectId.trim() : "";
    if (!cleanProjectId) return null;

    if (cleanProjectId === "default") {
      if (!this.resolveProjectId) {
        throw new AppError("GENERATION_CONFIGURATION_ERROR", "resolveProjectId is not configured.", {
          statusCode: 500,
        });
      }
      const resolved = await this.resolveProjectId({ userId, projectId: "default" });
      const id = typeof resolved === "string" ? resolved : resolved?.id;
      if (!id) {
        throw new AppError("PROJECT_RESOLUTION_FAILED", "Failed to resolve default project.", {
          statusCode: 500,
        });
      }
      return id;
    }

    await this.assertOwns("project", cleanProjectId, userId);
    return cleanProjectId;
  }

  async _assertReferencesAndEntitiesOwned({
    userId,
    prompt = "",
    references = [],
    characters = [],
    elements = [],
    parameters = null,
  }) {
    const { characterIds: inlineCharIds, elementIds: inlineElemIds } = extractInlineEntityIds(prompt);
    const allRefs = [...new Set(references)];
    const allChars = [...new Set([...characters, ...inlineCharIds])];
    const allElems = [...new Set([...elements, ...inlineElemIds])];

    for (const refId of allRefs) {
      await this.assertOwnsAny(["asset", "character", "element", "media"], refId, userId);
    }
    for (const charId of allChars) {
      await this.assertOwnsAny(["character", "asset"], charId, userId);
    }
    for (const elemId of allElems) {
      await this.assertOwnsAny(["element", "asset"], elemId, userId);
    }

    if (parameters && typeof parameters === "object") {
      const seen = new Set();
      for (const field of MEDIA_PARAM_KEYS) {
        for (const mediaRefId of toMediaIdList(parameters[field])) {
          if (!mediaRefId || seen.has(mediaRefId)) continue;
          seen.add(mediaRefId);
          await this.assertOwnsAny(["asset", "media"], mediaRefId, userId);
        }
      }
    }
  }

  async _isAssetTrashed(assetId) {
    const assetRepo = this.db?.assets || this.db?.workflows;
    if (assetRepo && typeof assetRepo.findTrashedAssetIds === "function") {
      const trashed = await assetRepo.findTrashedAssetIds({ assetIds: [assetId] }).catch(() => []);
      if (Array.isArray(trashed) && trashed.includes(assetId)) return true;
    } else if (assetRepo && typeof assetRepo.findById === "function") {
      const row = await assetRepo.findById(assetId).catch(() => null);
      if (row?.deleted_at) return true;
    }
    return false;
  }

  _isValidCompletedMedia(media) {
    return Boolean(
      media &&
        (media.status === "success" || media.status === "completed") &&
        typeof media.url === "string" &&
        (media.url.startsWith("http://") || media.url.startsWith("https://"))
    );
  }

  async _resolveEditableSourceMedia(assetId) {
    const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia;
    const mediaRepo = this.db?.media || null;

    const hydrateItem = async (item) => {
      if (!item) return null;
      if (item.status !== undefined && item.url !== undefined) return item;
      const itemId = item.id || item.media_id;
      if (itemId && typeof mediaRepo?.findById === "function") {
        const full = await mediaRepo.findById(itemId).catch(() => null);
        if (full) return { ...item, ...full, id: full.id || itemId };
      }
      return item;
    };

    const rawPrimary =
      typeof assetMediaRepo?.getPrimaryMedia === "function"
        ? await assetMediaRepo.getPrimaryMedia(assetId)
        : null;
    const primaryMedia = await hydrateItem(rawPrimary);

    if (primaryMedia) {
      if (primaryMedia.status === "processing" || primaryMedia.status === "pending") {
        throw new AppError("primary_media_not_ready", "Primary media is still processing and cannot be edited yet.", {
          statusCode: 409,
          category: "USER_FAULT",
        });
      }
      if (this._isValidCompletedMedia(primaryMedia)) {
        return primaryMedia;
      }
    }

    const fallback =
      typeof assetMediaRepo?.findByAsset === "function"
        ? await getAssetPrimaryMedia(assetId, {
            excludeRoles: ["reference"],
            assetMediaRepository: assetMediaRepo,
            mediaRepository: mediaRepo || {},
          })
        : null;

    if (fallback && this._isValidCompletedMedia(fallback)) {
      return fallback;
    }

    throw createValidationError("Target asset has no completed primary media eligible for editing.", {
      code: "primary_media_invalid",
      param: "asset_id",
    });
  }

  async _resolveSourceUrlFromMediaOrAssetId(resourceId) {
    if (!resourceId || typeof resourceId !== "string") return null;
    const trimmed = resourceId.trim();
    if (!trimmed) return null;

    if (typeof this.db?.media?.findById === "function") {
      const m = await this.db.media.findById(trimmed).catch(() => null);
      if (this._isValidCompletedMedia(m)) {
        return { url: m.url, media: m };
      }
    }

    const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia;
    if (typeof assetMediaRepo?.getPrimaryMedia === "function") {
      const p = await assetMediaRepo.getPrimaryMedia(trimmed).catch(() => null);
      if (this._isValidCompletedMedia(p)) {
        return { url: p.url, media: p };
      }
    }
    if (typeof assetMediaRepo?.findByAsset === "function") {
      const p = await getAssetPrimaryMedia(trimmed, {
        excludeRoles: ["reference"],
        assetMediaRepository: assetMediaRepo,
        mediaRepository: this.db?.media || {},
      }).catch(() => null);
      if (this._isValidCompletedMedia(p)) {
        return { url: p.url, media: p };
      }
    }

    return null;
  }

  async _resolveSourceAssetId({ parameters = {}, references = [] } = {}) {
    const candidates = [];
    const pushIds = (val) => {
      for (const id of toMediaIdList(val)) {
        if (id && !RAW_HTTP_URL_REGEX.test(id) && !candidates.includes(id)) {
          candidates.push(id);
        }
      }
    };

    pushIds(parameters?.input_image);
    pushIds(parameters?.input_video);
    pushIds(parameters?.image_url);
    pushIds(parameters?.reference_video);
    pushIds(parameters?.images);
    pushIds(parameters?.reference_images);
    pushIds(parameters?.reference_videos);
    pushIds(references);

    if (candidates.length === 0) return null;

    const assetRepo = this.db?.assets || this.db?.workflows;
    const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia;

    for (const candidateId of candidates) {
      if (typeof assetRepo?.findById === "function") {
        const assetRow = await getAssetById({
          assetId: candidateId,
          assetRepository: assetRepo,
          assetMediaRepository: assetMediaRepo || {},
          mediaRepository: this.db?.media || {},
        }).catch(() => null);
        if (assetRow?.id) return assetRow.id;
      }
      if (typeof assetMediaRepo?.findByMedia === "function") {
        const links = await assetMediaRepo.findByMedia(candidateId).catch(() => []);
        const linkedAssetId =
          links?.[0]?.asset_id || links?.[0]?.assetId || links?.[0]?.workflow_id || links?.[0]?.workflowId || null;
        if (linkedAssetId) return linkedAssetId;
      }
    }

    return null;
  }

  async _acquireEditLock(assetId) {
    if (this._inFlightEditAssets.has(assetId)) {
      throw new AppError("edit_already_in_progress", "An edit is already in progress for this asset.", {
        statusCode: 409,
        category: "USER_FAULT",
      });
    }
    this._inFlightEditAssets.add(assetId);

    const lockKey = `lock:workflow-edit:${assetId}`;
    const token = randomUUID();
    let redisAcquired = false;

    const canUseRedis =
      this.redis &&
      typeof this.redis.set === "function" &&
      (this.redis.status === undefined || this.redis.status === "ready");

    if (canUseRedis) {
      try {
        const res = await this.redis.set(lockKey, token, "PX", EDIT_LOCK_TTL_MS, "NX");
        if (res !== "OK") {
          this._inFlightEditAssets.delete(assetId);
          throw new AppError("edit_already_in_progress", "An edit is already in progress for this asset.", {
            statusCode: 409,
            category: "USER_FAULT",
          });
        }
        redisAcquired = true;
      } catch (err) {
        if (err instanceof AppError) throw err;
        logger.warn(
          { assetId, err: err?.message },
          "[GenerationV1Service] Edit Redis lock unavailable; falling back to in-process edit guard"
        );
      }
    }

    return {
      release: async () => {
        this._inFlightEditAssets.delete(assetId);
        if (!redisAcquired) return;
        try {
          if (typeof this.redis.eval === "function") {
            await this.redis.eval(RELEASE_LOCK_LUA, 1, lockKey, token);
          } else if (typeof this.redis.del === "function") {
            await this.redis.del(lockKey);
          }
        } catch (releaseErr) {
          logger.warn(
            { assetId, err: releaseErr?.message },
            "[GenerationV1Service] Failed to release edit Redis lock"
          );
        }
      },
    };
  }

  async _markMediaListFailedSafe(mediaIds = [], errorMessage = "Generation failed.") {
    const ids = Array.isArray(mediaIds) ? [...new Set(mediaIds.filter(Boolean))] : [];
    if (ids.length === 0 || !this.db?.media) return;

    for (const mediaId of ids) {
      try {
        if (typeof this.db.media.failMediaIfNotSuccess === "function") {
          await this.db.media.failMediaIfNotSuccess(mediaId, errorMessage);
        } else if (typeof this.db.media.updateMedia === "function") {
          await this.db.media.updateMedia(mediaId, { status: "failed", error_message: errorMessage });
        } else if (typeof this.db.media.updateFields === "function") {
          await this.db.media.updateFields(mediaId, { status: "failed", error_message: errorMessage });
        }
      } catch (err) {
        logger.warn(
          { mediaId, err: err?.message },
          "[GenerationV1Service] Best-effort media failure update failed"
        );
      }
    }
  }

  async _rollbackHoldSafe({ billingReferenceId, userId, generationId, amount, reason }) {
    if (!billingReferenceId || typeof this.rollbackCredits !== "function") return;
    try {
      await this.rollbackCredits(billingReferenceId);
    } catch (rollbackErr) {
      logger.error(
        {
          event: "billing.rollback_failed",
          billingReferenceId,
          generationId,
          userId,
          amount,
          reason,
          err: rollbackErr?.message || String(rollbackErr),
        },
        `[GenerationV1Service] CRITICAL: Failed to rollback credit hold "${billingReferenceId}" (${reason})`
      );
      if (this.failedOpsService && typeof this.failedOpsService.record === "function") {
        await this.failedOpsService
          .record({
            operationType: "ROLLBACK",
            referenceId: billingReferenceId,
            userId,
            amount: Number(amount) || 0,
            payload: { generationId, reason },
            failureReason: rollbackErr?.message || String(rollbackErr),
          })
          .catch(() => {});
      }
    }
  }

  _formatCreateResponseDto(row) {
    const mediaId = Array.isArray(row.media_ids) && row.media_ids.length > 0 ? row.media_ids[0] : null;
    return {
      id: row.id,
      status: row.status || "queued",
      model: row.model,
      modality: row.modality,
      operation: row.operation,
      asset_id: row.asset_id ?? null,
      ...(row.character_id ? { character_id: row.character_id } : {}),
      media_id: mediaId,
      project_id: row.project_id,
      credits_held: Number(row.credits_held ?? 0),
      poll_url: `/v1/generations/${row.id}`,
      webhook_url: row.webhook_url ?? null,
      metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
      created_at: row.created_at ?? new Date().toISOString(),
    };
  }

  async _hydrateOutputsForRow(row, mediaByIdMap = null) {
    const mediaIds = Array.isArray(row.media_ids) ? row.media_ids.filter(Boolean) : [];
    if (mediaIds.length === 0) return [];

    let mediaMap = mediaByIdMap;
    if (!mediaMap) {
      mediaMap = new Map();
      if (this.db?.media) {
        if (typeof this.db.media.findByIds === "function") {
          const rows = (await this.db.media.findByIds(mediaIds).catch(() => [])) || [];
          for (const m of Array.isArray(rows) ? rows : []) {
            if (m?.id) mediaMap.set(m.id, m);
          }
        } else if (typeof this.db.media.findById === "function") {
          for (const mId of mediaIds) {
            const m = await this.db.media.findById(mId).catch(() => null);
            if (m?.id) mediaMap.set(m.id, m);
          }
        }
      }
    }

    const versionByMediaId = new Map();
    const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia;
    if (row.asset_id && typeof assetMediaRepo?.findByAsset === "function") {
      const links = (await assetMediaRepo.findByAsset(row.asset_id).catch(() => [])) || [];
      for (const link of Array.isArray(links) ? links : []) {
        const mId = link?.media_id || link?.mediaId || link?.id;
        const ver = link?.version_number ?? link?.versionNumber;
        if (mId && ver !== undefined && ver !== null) {
          versionByMediaId.set(mId, ver);
        }
      }
    }

    const outputs = [];
    for (const mId of mediaIds) {
      const m = mediaMap.get(mId);
      if (!m || !this._isValidCompletedMedia(m)) continue;
      outputs.push(
        formatGenerationOutputDto(m, {
          assetId: row.asset_id ?? null,
          modality: row.modality,
          versionNumber: versionByMediaId.has(mId) ? versionByMediaId.get(mId) : null,
        })
      );
    }

    return outputs;
  }

  async _formatInspectionDto(row, mediaByIdMap = null) {
    const outputs = await this._hydrateOutputsForRow(row, mediaByIdMap);
    const mediaId = Array.isArray(row.media_ids) && row.media_ids.length > 0 ? row.media_ids[0] : null;
    return {
      id: row.id,
      status: row.status,
      model: row.model,
      modality: row.modality,
      operation: row.operation,
      asset_id: row.asset_id ?? null,
      ...(row.character_id ? { character_id: row.character_id } : {}),
      media_id: mediaId,
      project_id: row.project_id,
      outputs,
      usage: buildUsage(row),
      error: buildError(row),
      timing: computeTiming(row),
      poll_url: `/v1/generations/${row.id}`,
      webhook_url: row.webhook_url ?? null,
      metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
      created_at: row.created_at ?? null,
    };
  }

  // ── Public /v1/generations Service Methods ─────────────────────────────────

  /**
   * Unified async generation intake (`POST /v1/generations`).
   * Strictly enforces hold-first billing BEFORE any DB writes, DB idempotency replay
   * on `23505`, and synchronous rollback + compensation on any post-hold failure.
   */
  async createGeneration({
    userId,
    model = null,
    operation = null,
    input = {},
    characters = [],
    elements = [],
    references = [],
    assetId = null,
    characterId = null,
    projectId = null,
    folderId = null,
    webhookUrl = null,
    webhookEvents = null,
    metadata = {},
    idempotencyKey = null,
  } = {}) {
    if (!userId || userId === "anonymous") {
      throw new AppError("unauthorized", "Authentication required.", { statusCode: 401 });
    }

    const generationRepo = this._requireGenerationRepo();
    const dispatcher = this._requireWorkflowDispatcher();

    // 1. Basic structural & security validation (ZERO DB writes)
    if (input !== undefined && input !== null && !isPlainObject(input)) {
      throw createValidationError("input must be a plain JSON object.", { param: "input" });
    }
    if (metadata !== undefined && metadata !== null && !isPlainObject(metadata)) {
      throw createValidationError("metadata must be a plain JSON object.", { param: "metadata" });
    }
    const safeInput = isPlainObject(input) ? { ...input } : {};
    const safeMetadata = isPlainObject(metadata) ? { ...metadata } : {};

    const cleanAssetId = typeof assetId === "string" && assetId.trim() ? assetId.trim() : null;
    const cleanCharacterId = typeof characterId === "string" && characterId.trim() ? characterId.trim() : null;
    const cleanFolderId = typeof folderId === "string" && folderId.trim() ? folderId.trim() : null;
    const normalizedIdempotencyKey =
      typeof idempotencyKey === "string" && idempotencyKey.trim() ? idempotencyKey.trim() : null;

    const normalizedWebhookUrl = validateWebhookUrl(webhookUrl);
    const normalizedWebhookEvents = validateWebhookEvents(webhookEvents);

    const rawOperation = typeof operation === "string" && operation.trim() ? operation.trim().toLowerCase() : null;
    if (rawOperation && !OPERATION_SET.has(rawOperation)) {
      throw createValidationError(
        `Unsupported operation "${rawOperation}". Allowed: ${GENERATION_OPERATIONS.join(", ")}.`,
        { param: "operation" }
      );
    }

    // Security boundary: forbid any raw http(s) URLs in input, references, characters, elements
    assertNoRawUrls(
      safeInput,
      "input",
      (path) => `Parameter "${path}": direct URLs are not permitted. Use resource IDs only.`
    );
    const sanitizedReferences = this._parseNonUrlResourceIds(references, "references");
    const sanitizedCharacters = this._parseNonUrlResourceIds(characters, "characters");
    const sanitizedElements = this._parseNonUrlResourceIds(elements, "elements");

    // 2. Resolve Operation, Model, Modality, and V3 Workflow Target
    const rawModel = typeof model === "string" && model.trim() ? model.trim() : null;
    let resolvedOperation = rawOperation;
    let resolvedModel = null;
    let isGuidedImageEdit = false;

    if (resolvedOperation && GUIDED_STUDIO_OPERATIONS.has(resolvedOperation)) {
      const lockedId =
        resolvedOperation === "image_edit" ? IMAGE_EDIT_MODELS.edit : IMAGE_EDIT_MODELS[resolvedOperation];
      if (rawModel && this._canonicalizeModelIdSafe(rawModel) !== lockedId) {
        throw createValidationError(
          `Model selection is server-locked to "${lockedId}" for "${resolvedOperation}".`,
          { code: "model_locked", param: "model" }
        );
      }
      if (!cleanAssetId) {
        throw createValidationError(`asset_id is required for "${resolvedOperation}".`, {
          param: "asset_id",
        });
      }
      resolvedModel = this._resolvePublicModel(lockedId);
      isGuidedImageEdit = true;
    } else if (resolvedOperation === "character_sheet") {
      const lockedId = "gpt_image_2";
      if (rawModel && this._canonicalizeModelIdSafe(rawModel) !== lockedId) {
        throw createValidationError(
          `Model selection is server-locked to "${lockedId}" for "character_sheet".`,
          { code: "model_locked", param: "model" }
        );
      }
      if (!cleanCharacterId) {
        throw createValidationError('character_id is required for "character_sheet".', {
          param: "character_id",
        });
      }
      resolvedModel = this._resolvePublicModel(lockedId);
    } else if (resolvedOperation === "remove_background") {
      resolvedModel = this._resolvePublicModel(rawModel || DEFAULT_REMOVE_BACKGROUND_MODEL);
      const tasks = Array.isArray(resolvedModel.tasks) ? resolvedModel.tasks : [];
      if (!tasks.includes("remove_background") && resolvedModel.domain !== "remove_background") {
        throw createValidationError(
          `Model "${resolvedModel.id}" does not support "remove_background".`,
          { code: "model_task_mismatch", param: "model" }
        );
      }
    } else if (resolvedOperation === "edit" && !rawModel && cleanAssetId) {
      // Guided edit shorthand when `operation: "edit"` + `asset_id` without explicit model
      resolvedModel = this._resolvePublicModel(IMAGE_EDIT_MODELS.edit);
      isGuidedImageEdit = true;
    } else {
      if (!rawModel) {
        throw createValidationError("model is required.", { param: "model" });
      }
      resolvedModel = this._resolvePublicModel(rawModel);
      if (!resolvedOperation) {
        resolvedOperation = inferOperationFromModel(resolvedModel, { hasAssetId: Boolean(cleanAssetId) });
      } else {
        const allowedTasks = resolveAllowedTasksForOperation(resolvedOperation);
        const modelTasks = Array.isArray(resolvedModel.tasks) ? resolvedModel.tasks : [];
        if (allowedTasks && !modelTasks.some((t) => allowedTasks.includes(t))) {
          throw createValidationError(
            `Model "${resolvedModel.id}" is not eligible for operation "${resolvedOperation}".`,
            { code: "model_task_mismatch", param: "model" }
          );
        }
      }
    }

    const resolvedModelId = resolvedModel.id;
    const resolvedModality = inferModality(resolvedOperation, resolvedModel);
    const {
      target: workflowTarget,
      workflowId,
      stepId: resolvedStepId,
    } = resolveWorkflowTarget(resolvedOperation, resolvedModality, { isGuidedImageEdit });

    // 3. Ownership & Target Resolution (Project, Asset, Character, References, Entities — ZERO DB writes)
    let resolvedProjectId = null;
    let validatedFolderId = cleanFolderId;
    let primaryMedia = null;
    let sourceMediaId = null;
    let targetCharacter = null;
    let editLock = null;

    try {
      if (resolvedOperation === "character_sheet") {
        const ownedChar = await this.assertOwns("character", cleanCharacterId, userId);
        targetCharacter =
          ownedChar && typeof ownedChar === "object" && ownedChar.project_id
            ? ownedChar
            : (await this.db?.characters?.findByCharacterId?.(cleanCharacterId).catch(() => null)) ||
              (await this.db?.characters?.findById?.(cleanCharacterId).catch(() => null));
        if (!targetCharacter) {
          throw new GenerationNotFoundError("Character not found.", { resourceId: cleanCharacterId });
        }
        resolvedProjectId =
          targetCharacter.project_id ||
          (await this._resolveProjectIdForWrite({ userId, projectId, folderId: cleanFolderId }));
      } else if (cleanAssetId) {
        const ownedAsset = await this.assertOwns("asset", cleanAssetId, userId);
        const assetRepo = this.db?.assets || this.db?.workflows;
        const assetMediaRepo = this.db?.assetMedia || this.db?.workflowMedia;
        const asset =
          ownedAsset && typeof ownedAsset === "object" && (ownedAsset.project_id || ownedAsset.projectId)
            ? ownedAsset
            : typeof assetRepo?.findById === "function"
              ? await getAssetById({
                  assetId: cleanAssetId,
                  assetRepository: assetRepo,
                  assetMediaRepository: assetMediaRepo || {},
                  mediaRepository: this.db?.media || {},
                })
              : null;
        if (!asset) {
          throw new GenerationNotFoundError("Asset not found.", { resourceId: cleanAssetId });
        }
        const sourceTypeUpper = String(
          asset.source_type || asset.sourceType || asset.workflow_type || asset.workflowType || ""
        )
          .trim()
          .toUpperCase();
        if (sourceTypeUpper && !EDITABLE_CONTAINER_SOURCE_TYPES.has(sourceTypeUpper)) {
          throw createValidationError(
            `In-place editing is not supported on "${sourceTypeUpper}" assets.`,
            { code: "unsupported_asset_type", param: "asset_id" }
          );
        }
        if (await this._isAssetTrashed(cleanAssetId)) {
          throw new AppError("asset_trashed", "Cannot edit a trashed asset.", {
            statusCode: 409,
            category: "USER_FAULT",
          });
        }

        // Acquire exclusive edit lock BEFORE inspecting primary media or holding credits
        editLock = await this._acquireEditLock(cleanAssetId);

        resolvedProjectId =
          asset.project_id ??
          asset.projectId ??
          (await this._resolveProjectIdForWrite({ userId, projectId, folderId: cleanFolderId }));

        primaryMedia = await this._resolveEditableSourceMedia(cleanAssetId);
        sourceMediaId = primaryMedia.id || primaryMedia.media_id;
        assertAllowedMediaType(
          primaryMedia,
          resolvedModality === "video" ? ["video", "image"] : ["image"],
          sourceMediaId
        );
      } else {
        resolvedProjectId = await this._resolveProjectIdForWrite({
          userId,
          projectId,
          folderId: cleanFolderId,
        });
        if (cleanFolderId && typeof this.folderService?.validateAndAssertUsable === "function") {
          validatedFolderId = await this.folderService.validateAndAssertUsable(
            cleanFolderId,
            userId,
            resolvedProjectId
          );
        }
      }

    // Extract flat/nested parameters for ownership verification
    const nestedParams = isPlainObject(safeInput.parameters) ? safeInput.parameters : {};
    const {
      prompt: rawPromptFromInput,
      parameters: _ignoredNestedParams,
      ...flatRestInput
    } = safeInput;
    const combinedRawParams = { ...nestedParams, ...flatRestInput };

    const initialPromptText = typeof rawPromptFromInput === "string" ? rawPromptFromInput.trim() : "";

    await this._assertReferencesAndEntitiesOwned({
      userId,
      prompt: initialPromptText,
      references: sanitizedReferences,
      characters: sanitizedCharacters,
      elements: sanitizedElements,
      parameters: combinedRawParams,
    });

    // 4. Normalize Input, Validate Model Contract, Dry-Run Verify & Calculate Exact Cost (ZERO DB writes)
    let finalPrompt = initialPromptText;
    let sanitizedParams = {};
    let editSettings = null;
    let width = Number(primaryMedia?.width) > 0 ? Number(primaryMedia.width) : 1024;
    let height = Number(primaryMedia?.height) > 0 ? Number(primaryMedia.height) : 1024;
    let aspectRatio = resolvedModality === "video" ? "16:9" : "1:1";
    let sourceImageUrl = primaryMedia?.url || null;
    let inputVideoUrl = null;
    let effectiveReferences = [...sanitizedReferences];
    let effectiveCharacters = [...sanitizedCharacters];
    let effectiveElements = [...sanitizedElements];

    if (resolvedOperation === "relight" || resolvedOperation === "angles" || isGuidedImageEdit) {
      const guidedBody =
        resolvedOperation === "relight" || resolvedOperation === "angles"
          ? {
              asset_id: cleanAssetId,
              ...flatRestInput,
              ...(rawPromptFromInput !== undefined ? { prompt: rawPromptFromInput } : {}),
              ...(Object.keys(nestedParams).length > 0 ? { parameters: nestedParams } : {}),
            }
          : {
              asset_id: cleanAssetId,
              ...(rawPromptFromInput !== undefined ? { prompt: rawPromptFromInput } : {}),
              references: sanitizedReferences,
              characters: sanitizedCharacters,
              elements: sanitizedElements,
              ...(Object.keys(nestedParams).length > 0 || Object.keys(flatRestInput).length > 0
                ? { parameters: { ...nestedParams, ...flatRestInput } }
                : {}),
            };

      const parsed =
        resolvedOperation === "relight"
          ? parseRelightRequest(guidedBody)
          : resolvedOperation === "angles"
            ? parseAnglesRequest(guidedBody)
            : parseImageEditRequest(guidedBody);

      finalPrompt = parsed.prompt;
      editSettings = parsed.editSettings;
      effectiveReferences = parsed.references ?? sanitizedReferences;
      effectiveCharacters = parsed.characters ?? sanitizedCharacters;
      effectiveElements = parsed.elements ?? sanitizedElements;

      const derivedRatio =
        (typeof primaryMedia?.generation_config?.aspect_ratio === "string" &&
          primaryMedia.generation_config.aspect_ratio.trim()) ||
        calculateAspectRatio(width, height) ||
        "1:1";

      const resolvedEditParams = isPlainObject(parsed.parameters) ? { ...parsed.parameters } : {};
      if (!resolvedEditParams.aspect_ratio && resolvedModel.parameters?.aspect_ratio) {
        const arDef = resolvedModel.parameters.aspect_ratio;
        const allowedValues = Array.isArray(arDef.values) ? arDef.values.map(String) : null;
        resolvedEditParams.aspect_ratio =
          !allowedValues || allowedValues.length === 0 || allowedValues.includes(String(derivedRatio))
            ? derivedRatio
            : arDef.default || "1:1";
      }

      const preVal = this._filterClientParams(resolvedEditParams, ["images", "input_image", "prompt"]);
      const cleanGuided = this._validateModelContract(resolvedModelId, {
        ...preVal,
        prompt: finalPrompt,
      });
      sanitizedParams = {};
      for (const [k, v] of Object.entries(cleanGuided)) {
        if (k !== "prompt") sanitizedParams[k] = v;
      }
      aspectRatio = cleanGuided.aspect_ratio || derivedRatio || "1:1";
    } else if (resolvedOperation === "character_sheet") {
      width = 1344;
      height = 768;
      aspectRatio = "16:9";
      finalPrompt =
        initialPromptText ||
        (typeof targetCharacter?.description === "string" && targetCharacter.description.trim()) ||
        (typeof targetCharacter?.name === "string" && targetCharacter.name.trim()) ||
        "";
      if (!finalPrompt) {
        throw createValidationError("input.prompt is required for character_sheet.", {
          param: "input.prompt",
        });
      }
    } else if (resolvedOperation === "remove_background") {
      if (!sourceImageUrl) {
        const inputImageId =
          typeof combinedRawParams.input_image === "string" ? combinedRawParams.input_image.trim() : null;
        if (!inputImageId) {
          throw createValidationError(
            "Either asset_id or input.input_image is required for remove_background.",
            { param: "asset_id" }
          );
        }
        const resolvedSource = await this._resolveSourceUrlFromMediaOrAssetId(inputImageId);
        if (!resolvedSource?.url) {
          throw createValidationError("input.input_image must reference a completed image asset or media.", {
            code: "primary_media_invalid",
            param: "input.input_image",
          });
        }
        assertAllowedMediaType(resolvedSource.media, ["image"], resolvedSource.media?.id || inputImageId);
        sourceImageUrl = resolvedSource.url;
        if (Number(resolvedSource.media?.width) > 0) width = Number(resolvedSource.media.width);
        if (Number(resolvedSource.media?.height) > 0) height = Number(resolvedSource.media.height);
      }

      if (initialPromptText && !resolvedModel.parameters?.prompt) {
        throw createValidationError(
          `prompt is not supported by model "${resolvedModelId}".`,
          { code: "prompt_not_supported_for_model", param: "input.prompt" }
        );
      }

      const preVal = this._filterClientParams(combinedRawParams, ["images", "input_image", "prompt"]);
      const cleanRmbg = this._validateModelContract(resolvedModelId, {
        ...preVal,
        input_image: sourceImageUrl,
        ...(initialPromptText ? { prompt: initialPromptText } : {}),
      });
      sanitizedParams = {};
      for (const [k, v] of Object.entries(cleanRmbg)) {
        if (k !== "prompt" && k !== "input_image") {
          sanitizedParams[k] = v;
        }
      }
      finalPrompt = cleanRmbg.prompt || initialPromptText;
      aspectRatio = calculateAspectRatio(width, height) || "1:1";
    } else {
      // Standard & specialized model-driven operations:
      // generate, edit (with model), upscale, motion_control, image_layers, ads_studio, cinema_studio
      const metaResolved = resolveMediaMetadata(
        { parameters: combinedRawParams },
        resolvedModality === "video" ? "16:9" : undefined
      );
      if (!primaryMedia) {
        width = metaResolved.width;
        height = metaResolved.height;
      }
      aspectRatio =
        combinedRawParams.aspect_ratio ||
        (primaryMedia ? calculateAspectRatio(width, height) : null) ||
        metaResolved.aspect_ratio ||
        (resolvedModality === "video" ? "16:9" : "1:1");

      const normalizedParams = { ...combinedRawParams };
      for (const arrKey of ARRAY_MEDIA_PARAM_KEYS) {
        if (normalizedParams[arrKey] !== undefined && normalizedParams[arrKey] !== null) {
          normalizedParams[arrKey] = toMediaIdList(normalizedParams[arrKey]);
        }
      }
      if (aspectRatio && !normalizedParams.aspect_ratio && resolvedModel.parameters?.aspect_ratio) {
        const arDef = resolvedModel.parameters.aspect_ratio;
        const allowedVals = Array.isArray(arDef.values) ? arDef.values.map(String) : null;
        if (!allowedVals || allowedVals.length === 0 || allowedVals.includes(String(aspectRatio))) {
          normalizedParams.aspect_ratio = aspectRatio;
        }
      }

      const preVal = this._filterClientParams(normalizedParams);
      const promptDef = resolvedModel.parameters?.prompt;
      const isPromptRequired = Boolean(promptDef?.required === true);
      if (isPromptRequired && !initialPromptText) {
        throw createValidationError(`input.prompt is required for model "${resolvedModelId}".`, {
          code: "missing_prompt",
          param: "input.prompt",
        });
      }

      // Inject server-resolved asset media URL during validation when editing/upscaling an asset in-place
      const validationPayload = {
        ...preVal,
        ...(initialPromptText || promptDef ? { prompt: initialPromptText } : {}),
      };
      if (primaryMedia?.url) {
        if (resolvedModality === "video" && resolvedModel.parameters?.input_video && !validationPayload.input_video) {
          validationPayload.input_video = primaryMedia.url;
          inputVideoUrl = primaryMedia.url;
        } else if (resolvedModel.parameters?.input_image && !validationPayload.input_image) {
          validationPayload.input_image = primaryMedia.url;
        }
      }

      const cleanStandard = this._validateModelContract(resolvedModelId, validationPayload);
      sanitizedParams = {};
      for (const [k, v] of Object.entries(cleanStandard)) {
        if (k === "prompt") continue;
        // Strip synthetic injected primaryMedia.url if it wasn't client-provided
        if (primaryMedia?.url && (k === "input_image" || k === "input_video") && v === primaryMedia.url && !preVal[k]) {
          continue;
        }
        sanitizedParams[k] = v;
      }
      finalPrompt = cleanStandard.prompt || initialPromptText;
      aspectRatio = cleanStandard.aspect_ratio || aspectRatio;

      // For in-place edits on image-generation-v3, prepend target assetId to references so resolve_refs binds source media
      if (cleanAssetId && workflowId === "image-generation-v3" && !effectiveReferences.includes(cleanAssetId)) {
        effectiveReferences = [cleanAssetId, ...effectiveReferences];
      }
    }

    // Build dry-run workflow input (uses dummy media_id strictly for verifyInput + calculateCost)
    const baseRuntimeInput = {
      prompt: finalPrompt,
      model: resolvedModelId,
      aspect_ratio: aspectRatio,
      width,
      height,
      references: effectiveReferences,
      characters:
        resolvedOperation === "character_sheet"
          ? [
              {
                name: targetCharacter?.name || "Character",
                description: finalPrompt,
              },
            ]
          : effectiveCharacters,
      elements: effectiveElements,
      parameters: sanitizedParams,
      ...(sourceImageUrl ? { source_image_url: sourceImageUrl } : {}),
      ...(sourceMediaId ? { source_media_id: sourceMediaId } : {}),
      ...(inputVideoUrl ? { input_video_url: inputVideoUrl } : {}),
      ...(editSettings ? { edit_settings: editSettings } : {}),
      ...(cleanCharacterId ? { character_id: cleanCharacterId, target_type: "character", target_id: cleanCharacterId } : {}),
      verify_ownership: false,
      project_id: resolvedProjectId,
    };

    const dryRunVerification = this.verifyWorkflowInput(workflowTarget, {
      ...baseRuntimeInput,
      media_id: "00000000-0000-0000-0000-000000000000",
    });
    if (!dryRunVerification?.valid) {
      const firstErr = dryRunVerification?.errors?.[0];
      throw createValidationError(
        firstErr?.message || `Generation input validation failed for workflow "${workflowId}".`,
        {
          code: normalizeErrorCode(firstErr?.code) || "invalid_parameter",
          param: firstErr?.field || "input",
        }
      );
    }

    const costEstimate = this.calculateWorkflowCost(workflowTarget, {
      ...baseRuntimeInput,
      media_id: "00000000-0000-0000-0000-000000000000",
    });
    const totalCredits = Number(
      typeof costEstimate === "number" ? costEstimate : costEstimate?.totalCredits
    );
    if (!Number.isFinite(totalCredits) || totalCredits < 0) {
      throw new AppError("PRICING_CONFIG_ERROR", "Unable to compute valid credit cost for generation.", {
        statusCode: 500,
      });
    }

      // 5. Generate IDs & HOLD-FIRST BILLING (STRICTLY BEFORE ANY DB WRITES to assets, media, or generations!)
      const generationId = randomUUID();
      const billingReferenceId = `gen:${generationId}`;
      let holdActive = false;
      let persistedMediaIds = [];
      let generationRowInserted = false;

      if (typeof this.reserveCredits === "function") {
        try {
          await this.reserveCredits({
            userId,
            amount: totalCredits,
            referenceId: billingReferenceId,
            metadata: {
              generation_id: generationId,
              model: resolvedModelId,
              operation: resolvedOperation,
              modality: resolvedModality,
            },
          });
          holdActive = true;
        } catch (billingErr) {
          if (
            billingErr instanceof BillingInsufficientFundsError ||
            billingErr?.code === "INSUFFICIENT_FUNDS" ||
            billingErr?.code === "INSUFFICIENT_CREDITS" ||
            billingErr?.name === "BillingInsufficientFundsError"
          ) {
            const required = billingErr.required ?? billingErr.context?.required ?? totalCredits;
            const available = billingErr.available ?? billingErr.context?.available ?? 0;
            throw createInsufficientCreditsError(required, available);
          }
          throw billingErr;
        }
      }

      // 7. Persist Placeholder + Generation Row + Enqueue (with full synchronous compensation)
      const initialGenerationConfig = {
        prompt: finalPrompt,
        model: resolvedModelId,
        operation: resolvedOperation,
        aspect_ratio: aspectRatio,
        ...(sourceMediaId ? { source_media_id: sourceMediaId } : {}),
        ...(editSettings ? { edit_settings: editSettings } : {}),
        parameters: sanitizedParams,
        generation_id: generationId,
        created_at: new Date().toISOString(),
      };

      let persistedAssetId = null;
      let persistedMediaId = null;

      try {
        if (resolvedOperation === "character_sheet") {
          const requestedMediaId = randomUUID();
          const createdMedia = await this.db.media.createMedia({
            id: requestedMediaId,
            project_id: resolvedProjectId,
            user_id: userId,
            step_id: resolvedStepId,
            media_type: "image",
            status: "processing",
            url: null,
            width,
            height,
            generation_config: initialGenerationConfig,
          });
          persistedMediaId = createdMedia?.id || requestedMediaId;
          persistedMediaIds = [persistedMediaId];
          if (typeof this.db?.characterMedia?.attachMedia === "function") {
            await this.db.characterMedia.attachMedia({
              characterId: cleanCharacterId,
              mediaId: persistedMediaId,
              role: "sheet",
            });
          }
        } else if (cleanAssetId) {
          const requestedMediaId = randomUUID();
          const appended = await this.appendMedia(this.db, {
            assetId: cleanAssetId,
            asset_id: cleanAssetId,
            workflowId: cleanAssetId,
            workflow_id: cleanAssetId,
            role: "edit",
            parentMediaId: sourceMediaId,
            parent_media_id: sourceMediaId,
            mediaData: {
              id: requestedMediaId,
              project_id: resolvedProjectId,
              user_id: userId,
              step_id: resolvedStepId,
              media_type: resolvedModality,
              url: null,
              width,
              height,
              generation_config: initialGenerationConfig,
            },
            setAsPrimary: true,
            initialStatus: "processing",
          });
          persistedAssetId = cleanAssetId;
          persistedMediaId = appended?.id || appended?.media_id || requestedMediaId;
          persistedMediaIds = [persistedMediaId];
        } else {
          const requestedAssetId = randomUUID();
          const requestedMediaId = randomUUID();
          const resolvedSourceAssetId = await this._resolveSourceAssetId({
            parameters: combinedRawParams,
            references: effectiveReferences,
          });
          const placeholder = await this.createPlaceholder(this.db, {
            assetId: requestedAssetId,
            workflowId: requestedAssetId,
            mediaId: requestedMediaId,
            projectId: resolvedProjectId,
            userId,
            displayName: (finalPrompt || `${resolvedModelId} ${resolvedOperation}`).slice(0, 60),
            sourceType: "generation",
            workflowType: "GENERATION",
            ...(resolvedSourceAssetId ? { sourceAssetId: resolvedSourceAssetId } : {}),
            folderId: validatedFolderId,
            stepId: resolvedStepId,
            mediaType: resolvedModality,
            width,
            height,
            generationConfig: initialGenerationConfig,
            operation: "generationV1:createPlaceholder",
          });
          persistedAssetId = placeholder.assetId || placeholder.workflowId || requestedAssetId;
          persistedMediaId = placeholder.mediaId || requestedMediaId;
          persistedMediaIds = [persistedMediaId];
        }
      } catch (placeholderErr) {
        logger.error(
          { generationId, billingReferenceId, err: placeholderErr?.message },
          "[GenerationV1Service] Placeholder persistence failed after credit hold; rolling back hold"
        );
        if (holdActive) {
          holdActive = false;
          await this._rollbackHoldSafe({
            billingReferenceId,
            userId,
            generationId,
            amount: totalCredits,
            reason: "placeholder_creation_failed",
          });
        }
        await this._markMediaListFailedSafe(persistedMediaIds, "Failed to persist placeholder media");
        throw createQueueDispatchError();
      }

      // Insert `public.generations` row (`status: "queued"`) with 23505 idempotency defense-in-depth
      let insertedRow;
      try {
        insertedRow = await generationRepo.create({
          id: generationId,
          user_id: userId,
          project_id: resolvedProjectId,
          asset_id: persistedAssetId,
          character_id: cleanCharacterId,
          media_ids: persistedMediaIds,
          model: resolvedModelId,
          modality: resolvedModality,
          operation: resolvedOperation,
          workflow_id: workflowId,
          status: "queued",
          input: safeInput,
          metadata: safeMetadata,
          credits_held: totalCredits,
          credits_charged: 0,
          billing_reference_id: billingReferenceId,
          webhook_url: normalizedWebhookUrl,
          webhook_events: normalizedWebhookEvents,
          idempotency_key: normalizedIdempotencyKey,
        });
        generationRowInserted = true;
      } catch (insertErr) {
        const isIdemDuplicate =
          String(insertErr?.code) === "23505" &&
          Boolean(normalizedIdempotencyKey) &&
          (!insertErr?.constraint || String(insertErr.constraint).includes("idem"));

        if (isIdemDuplicate) {
          logger.info(
            { generationId, userId, idempotencyKey: normalizedIdempotencyKey },
            "[GenerationV1Service] Postgres 23505 idempotency conflict; rolling back duplicate hold & replaying existing generation"
          );
          if (holdActive) {
            holdActive = false;
            await this._rollbackHoldSafe({
              billingReferenceId,
              userId,
              generationId,
              amount: totalCredits,
              reason: "idempotency_23505_replay",
            });
          }
          await this._markMediaListFailedSafe(persistedMediaIds, "Superseded by idempotent replay");

          const existing = await generationRepo.findByIdempotencyKey(userId, normalizedIdempotencyKey);
          if (existing) {
            return {
              generation: this._formatCreateResponseDto(existing),
              replayed: true,
            };
          }
        }

        logger.error(
          { generationId, billingReferenceId, err: insertErr?.message },
          "[GenerationV1Service] Failed to insert generation row after hold; compensating"
        );
        if (holdActive) {
          holdActive = false;
          await this._rollbackHoldSafe({
            billingReferenceId,
            userId,
            generationId,
            amount: totalCredits,
            reason: "generation_insert_failed",
          });
        }
        await this._markMediaListFailedSafe(persistedMediaIds, "Failed to persist generation record");
        throw createQueueDispatchError();
      }

      // 8. Enqueue BullMQ job via WorkflowDispatchService
      const runtimeInput = {
        ...baseRuntimeInput,
        asset_id: persistedAssetId,
        workflow_id: persistedAssetId,
        media_id: persistedMediaId,
        generation_id: generationId,
        serverAssetId: persistedAssetId,
        serverWorkflowId: persistedAssetId,
        serverMediaIds: persistedMediaIds,
        serverProjectId: resolvedProjectId,
      };

      const serverContext = {
        ...(persistedAssetId ? { assetId: persistedAssetId } : {}),
        ...(cleanCharacterId ? { characterId: cleanCharacterId, targetType: "character", targetId: cleanCharacterId } : {}),
        mediaIds: persistedMediaIds,
        projectId: resolvedProjectId,
        generationId,
        billingReferenceId,
        creditsHeld: totalCredits,
      };

      try {
        await dispatcher.dispatch({
          ...(typeof workflowTarget === "object" ? { workflow: workflowTarget } : { useCaseId: workflowTarget }),
          input: runtimeInput,
          userId,
          executionId: generationId,
          jobId: `usecase-${generationId}`,
          generationId,
          billingReferenceId,
          creditsHeld: totalCredits,
          traceId: generationId,
          serverContext,
        });
      } catch (dispatchErr) {
        logger.error(
          { generationId, billingReferenceId, err: dispatchErr?.message },
          "[GenerationV1Service] Queue dispatch failed; rolling back hold and failing placeholder/generation"
        );
        if (holdActive) {
          holdActive = false;
          await this._rollbackHoldSafe({
            billingReferenceId,
            userId,
            generationId,
            amount: totalCredits,
            reason: "queue_dispatch_failed",
          });
        }
        await this._markMediaListFailedSafe(persistedMediaIds, "Queue dispatch failed");
        if (generationRowInserted && typeof generationRepo.markFailed === "function") {
          await generationRepo
            .markFailed(generationId, {
              errorCode: "queue_dispatch_failed",
              errorMessage: "Generation service is temporarily unavailable. Please try again shortly.",
              completedAt: new Date().toISOString(),
            })
            .catch(() => {});
        }
        throw createQueueDispatchError();
      }

      return {
        generation: this._formatCreateResponseDto(insertedRow),
        replayed: false,
      };
    } finally {
      if (editLock) {
        await editLock.release();
      }
    }
  }

  _validateModelContract(modelId, validationInput) {
    try {
      const cleaned = this.validateModelInputs(modelId, validationInput, {
        allowSystemOnly: false,
        allowInactive: false,
      });
      return cleaned && typeof cleaned === "object" ? cleaned : {};
    } catch (valErr) {
      if (valErr instanceof ModelsNotFoundError || valErr?.statusCode === 404) {
        throw createModelNotFoundError(modelId);
      }
      const statusCode = valErr?.statusCode >= 400 && valErr?.statusCode < 500 ? valErr.statusCode : 400;
      const err = new ValidationError(
        normalizeErrorCode(valErr?.code) || "invalid_parameter",
        valErr?.message || "Invalid model input parameters.",
        {
          statusCode,
          context: valErr?.field ? { param: `input.${valErr.field}` } : {},
        }
      );
      if (valErr?.field) {
        err.param = `input.${valErr.field}`;
      }
      throw err;
    }
  }

  /**
   * Inspects a single owned generation with hydrated `outputs[]`, `usage`, `error`, `timing`, and `metadata`.
   * Returns 404 for missing or foreign generations.
   */
  async getGeneration({ generationId, userId } = {}) {
    if (!userId || userId === "anonymous") {
      throw new AppError("unauthorized", "Authentication required.", { statusCode: 401 });
    }
    const cleanId = typeof generationId === "string" ? generationId.trim() : "";
    if (!cleanId) {
      throw createValidationError("generation id is required.", { param: "id" });
    }

    const generationRepo = this._requireGenerationRepo();
    const row = await generationRepo.findOwnedById(cleanId, userId);
    if (!row) {
      const err = new GenerationNotFoundError("Generation not found.", { resourceId: cleanId });
      err.code = "generation_not_found";
      throw err;
    }

    return this._formatInspectionDto(row);
  }

  /**
   * Keyset-paginated generation list with optional filters (`project_id`, `asset_id`, `status`, `modality`, `model`).
   */
  async listGenerations({
    userId,
    projectId = null,
    assetId = null,
    status = null,
    modality = null,
    model = null,
    limit = 20,
    cursor = null,
  } = {}) {
    if (!userId || userId === "anonymous") {
      throw new AppError("unauthorized", "Authentication required.", { statusCode: 401 });
    }

    const generationRepo = this._requireGenerationRepo();
    const { limit: safeLimit, decodedCursor } = parsePaginationParams(
      { limit, cursor },
      { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
    );

    const cleanStatus = typeof status === "string" && status.trim() ? status.trim().toLowerCase() : null;
    if (cleanStatus && !STATUS_SET.has(cleanStatus)) {
      throw createValidationError(
        `Invalid status "${cleanStatus}". Allowed: ${GENERATION_STATUSES.join(", ")}.`,
        { param: "status" }
      );
    }

    const cleanModality = typeof modality === "string" && modality.trim() ? modality.trim().toLowerCase() : null;
    if (cleanModality && !MODALITY_SET.has(cleanModality)) {
      throw createValidationError(
        `Invalid modality "${cleanModality}". Allowed: ${GENERATION_MODALITIES.join(", ")}.`,
        { param: "modality" }
      );
    }

    const cleanModel = typeof model === "string" && model.trim() ? model.trim() : null;
    const resolvedProjectId = await this._resolveProjectIdForList({ userId, projectId });

    const cleanAssetId = typeof assetId === "string" && assetId.trim() ? assetId.trim() : null;
    if (cleanAssetId) {
      await this.assertOwns("asset", cleanAssetId, userId);
    }

    const { items, hasMore, nextCursor } = await generationRepo.listPaginated({
      userId,
      projectId: resolvedProjectId,
      assetId: cleanAssetId,
      status: cleanStatus,
      modality: cleanModality,
      model: cleanModel,
      limit: safeLimit,
      decodedCursor,
    });

    // Batch-hydrate media records across the page to avoid N+1 queries
    const allMediaIds = [
      ...new Set(
        items.flatMap((row) => (Array.isArray(row.media_ids) ? row.media_ids : [])).filter(Boolean)
      ),
    ];
    const mediaMap = new Map();
    if (allMediaIds.length > 0 && this.db?.media) {
      if (typeof this.db.media.findByIds === "function") {
        const fetched = (await this.db.media.findByIds(allMediaIds).catch(() => [])) || [];
        for (const m of Array.isArray(fetched) ? fetched : []) {
          if (m?.id) mediaMap.set(m.id, m);
        }
      } else if (typeof this.db.media.findById === "function") {
        for (const mId of allMediaIds) {
          const m = await this.db.media.findById(mId).catch(() => null);
          if (m?.id) mediaMap.set(m.id, m);
        }
      }
    }

    const data = await Promise.all(items.map((row) => this._formatInspectionDto(row, mediaMap)));

    return {
      data,
      meta: {
        limit: safeLimit,
        has_more: Boolean(hasMore),
        next_cursor: nextCursor ?? null,
      },
    };
  }

  /**
   * Atomically cancels a queued generation, removes the BullMQ job best-effort,
   * refunds the billing hold, and marks placeholder media failed.
   * Returns 404 if missing/foreign, 409 (`generation_not_cancelable`) if no longer queued.
   */
  async cancelGeneration({ generationId, userId } = {}) {
    if (!userId || userId === "anonymous") {
      throw new AppError("unauthorized", "Authentication required.", { statusCode: 401 });
    }
    const cleanId = typeof generationId === "string" ? generationId.trim() : "";
    if (!cleanId) {
      throw createValidationError("generation id is required.", { param: "id" });
    }

    const generationRepo = this._requireGenerationRepo();
    const existing = await generationRepo.findOwnedById(cleanId, userId);
    if (!existing) {
      const err = new GenerationNotFoundError("Generation not found.", { resourceId: cleanId });
      err.code = "generation_not_found";
      throw err;
    }

    if (existing.status !== "queued") {
      const err = new AppError(
        "generation_not_cancelable",
        `Generation "${cleanId}" cannot be canceled because its status is "${existing.status}".`,
        {
          statusCode: 409,
          category: "USER_FAULT",
          retryable: false,
          context: { status: existing.status },
        }
      );
      err.code = "generation_not_cancelable";
      throw err;
    }

    const canceledRow = await generationRepo.markCanceled(cleanId, {
      completedAt: new Date().toISOString(),
    });
    if (!canceledRow) {
      const err = new AppError(
        "generation_not_cancelable",
        `Generation "${cleanId}" could not be canceled because execution already started.`,
        {
          statusCode: 409,
          category: "USER_FAULT",
          retryable: false,
        }
      );
      err.code = "generation_not_cancelable";
      throw err;
    }

    // Best-effort remove BullMQ job
    if (this.workflowDispatcher && typeof this.workflowDispatcher.removeJob === "function") {
      await this.workflowDispatcher.removeJob(`usecase-${cleanId}`).catch(() => {});
    }

    // Refund billing hold (idempotent; records in failedOpsService on failure)
    if (canceledRow.billing_reference_id) {
      await this._rollbackHoldSafe({
        billingReferenceId: canceledRow.billing_reference_id,
        userId,
        generationId: cleanId,
        amount: canceledRow.credits_held,
        reason: "canceled_by_user",
      });
    }

    // Mark placeholder media as failed
    await this._markMediaListFailedSafe(canceledRow.media_ids, "Canceled by user");

    return this._formatInspectionDto(canceledRow);
  }
}

export default GenerationV1Service;
