/**
 * ImageEditV3 Workflow Blueprint (`image-edit-v3`)
 *
 * Declarative 4-node in-place image editing pipeline with server-locked
 * Runway `nano_banana_2_1` model and fixed execution parameters owned
 * directly by the use-case workflow definition (not delegated to client
 * input or model-management defaults).
 */
export const IMAGE_EDIT_MODEL = "nano_banana_2_1";

export const IMAGE_EDIT_FIXED_PARAMETERS = Object.freeze({
  resolution: "1k",
  thinking_level: "medium",
  output_count: 1,
});

export const imageEditV3 = Object.freeze({
  id: "image-edit-v3",
  aliases: Object.freeze(["image-edit", "imageEdit"]),
  name: "Image Edit V3",
  version: "3.1.0",
  category: "image",
  requiredInputs: Object.freeze(["prompt", "source_image_url"]),
  rules: Object.freeze({
    allowClientModelSelection: false,
    lockedModel: "nano_banana_2_1",
    allowSystemOnlyModels: false,
    promptPolicy: "required",
    maxOutputs: 1,
  }),
  description:
    "Declarative 4-node in-place image editing pipeline locked to Runway nano_banana_2_1 with use-case-owned fixed parameters, single-call LLM safety/translation/edit synthesis, and explicit media persistence.",

  nodes: [
    {
      id: "resolve_refs",
      type: "base.resolve_references",
      inputs: {
        prompt: { fromInput: "prompt" },
        media_id: { fromInput: "source_image_url" },
        references: { fromInput: "references", default: [] },
        characters: { fromInput: "characters", default: [] },
        elements: { fromInput: "elements", default: [] },
        allowedMediaTypes: ["image"],
        maxReferences: { fromInput: "max_references", default: 14 },
        verify_ownership: { fromInput: "verify_ownership", default: true },
      },
    },
    {
      id: "llm_process",
      type: "base.llm",
      inputs: {
        prompt: { fromNode: "resolve_refs", output: "prepared_prompt" },
        skills: ["system-safety", "translate", "image-edit"],
        timeout_ms: 15000,
      },
    },
    {
      id: "generate_image",
      type: "base.image_generate",
      inputs: {
        model: IMAGE_EDIT_MODEL,
        operation: "edit",
        prompt: { fromNode: "llm_process", output: "text" },
        images: { fromNode: "resolve_refs", output: "reference_urls" },
        parameters: {
          ...IMAGE_EDIT_FIXED_PARAMETERS,
          aspect_ratio: { fromInput: "aspect_ratio", default: "1:1" },
        },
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
});

export default imageEditV3;
