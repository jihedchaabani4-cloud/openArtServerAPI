const IMAGE_GENERATION_MEDIA_PARAMETERS = Object.freeze([
  "input_image",
  "images",
  "reference_images",
  "mask",
]);

export const imageGenerationV3 = Object.freeze({
  id: "image-generation-v3",
  aliases: Object.freeze(["imageGeneration"]),
  name: "Image Generation V3",
  version: "3.0.0",
  category: "image",
  requiredInputs: Object.freeze(["prompt"]),
  rules: Object.freeze({
    allowedTasks: Object.freeze(["image_generation"]),
    allowClientModelSelection: true,
    allowSystemOnlyModels: false,
    promptPolicy: "schema",
    mediaParameters: IMAGE_GENERATION_MEDIA_PARAMETERS,
    maxOutputs: 1,
  }),
  description:
    "Declarative 4-node image generation pipeline: reference & tag resolution, single-call LLM safety check + translation + image prompt preparation, image generation, and explicit media persistence.",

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
        mediaParameters: IMAGE_GENERATION_MEDIA_PARAMETERS,
        allowedMediaTypes: ["image"],
        maxReferences: { fromInput: "max_references" },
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
        model: { fromInput: "model", default: "nano_banana_2_1" },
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
});

export default imageGenerationV3;
