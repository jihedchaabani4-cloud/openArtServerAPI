/**
 * Built-in V1 Text Node (`core.text@1`, visibility: "public").
 * Enforces <= 64 KB UTF-8 text payload and outputs `{ text }`.
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

export const MAX_TEXT_NODE_BYTES = 65_536;

export const textNode = {
  description: {
    name: "core.text",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Text",
    category: "core",
    summary: "Produces a plain text output (<= 64 KB UTF-8).",
    capabilities: [],
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Text Output" }],
    properties: [
      { key: "text", displayName: "Text", type: "string", multiline: true, supportsExpressions: true, required: true },
    ],
  },

  paramsSchema: z.object({
    text: z.string(),
  }),

  async execute(ctx) {
    const text = ctx.params.text;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_TEXT_NODE_BYTES) {
      throw new FlowValidationError(
        `core.text payload exceeds maximum size of ${MAX_TEXT_NODE_BYTES} bytes (got ${bytes})`,
        { code: "FLOW_TEXT_LIMIT_EXCEEDED", nodeId: ctx.nodeId }
      );
    }
    return {
      kind: "output",
      outputs: [[{ json: { text } }]],
    };
  },
};

export default textNode;
