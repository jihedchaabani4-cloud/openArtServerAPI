export const imageRemoveBackgroundV3 = Object.freeze({
  id: "image-remove-background-v3",
  aliases: Object.freeze(["image-remove-background", "imageRemoveBackground", "remove-background"]),
  name: "Image Remove Background V3",
  version: "3.0.0",
  category: "image",
  requiredInputs: Object.freeze(["source_image_url"]),
  rules: Object.freeze({
    allowedTasks: Object.freeze(["remove_background"]),
    allowClientModelSelection: true,
    allowSystemOnlyModels: false,
    promptPolicy: "optional",
    mediaParameters: Object.freeze(["input_image"]),
    maxOutputs: 1,
  }),
  description:
    "Direct 2-node background removal pipeline (zero LLM): executes the selected remove-background model directly on the resolved source image and persists the output media.",

  nodes: [
    {
      id: "generate_image",
      type: "base.image_generate",
      inputs: {
        model: { fromInput: "model", default: "bria_remove_background_2_0" },
        operation: "remove_background",
        prompt: { fromInput: "prompt", default: "" },
        images: { fromInput: "source_image_url" },
        parameters: { fromInput: "parameters", default: {} },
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
});

export default imageRemoveBackgroundV3;
